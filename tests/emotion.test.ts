import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutputTap } from 'cortico/core/types.ts';
import {
  FISH_VOICE,
  FishKeyStore,
  FishVoiceWorld,
  SentenceChunker,
  matchPresetByStageTokens,
  parseStageMarkerTokens,
  resolveFishEmotionTag,
  type AudioPlayer,
  type FishVoiceConfigSection,
  type FishVoicePreset,
} from '../src/index.ts';

type StreamEvent = Parameters<OutputTap['onEvent']>[0];

const VALID_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]); // ID3...

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fish-voice-emotion-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Module 5: parseStageMarkerTokens & resolveFishEmotionTag', () => {
  it('splits a marker into lowercase tokens', () => {
    expect(parseStageMarkerTokens('【happy, wave】')).toEqual(['happy', 'wave']);
    expect(parseStageMarkerTokens('<smug>')).toEqual(['smug']);
    expect(parseStageMarkerTokens('【生气】')).toEqual(['生气']);
    expect(parseStageMarkerTokens('【开心、眨眼】')).toEqual(['开心', '眨眼']);
    expect(parseStageMarkerTokens('')).toEqual([]);
  });

  it('picks exactly one main emotion and ignores neutral motions', () => {
    expect(resolveFishEmotionTag(parseStageMarkerTokens('【happy, wave】'))).toBe('[happy]');
    expect(resolveFishEmotionTag(parseStageMarkerTokens('【生气】'))).toBe('[angry]');
    expect(resolveFishEmotionTag(parseStageMarkerTokens('<smug>'))).toBe('[chuckling]');
    expect(resolveFishEmotionTag(parseStageMarkerTokens('【stand, nod】'))).toBeNull();
    expect(resolveFishEmotionTag([])).toBeNull();
  });

  it('matches presets by trigger words in token order', () => {
    const presets: FishVoicePreset[] = [
      { id: 'alpha', name: 'A', referenceId: 'ref-alpha', speed: 1.0, volume: 1.0, description: '' },
      {
        id: 'beta',
        name: 'B',
        referenceId: 'ref-beta',
        speed: 1.15,
        volume: 1.0,
        description: '',
        emotionTriggers: ['angry', 'pout'],
      },
      { id: 'ghost', name: 'C', referenceId: '   ', speed: 1.0, volume: 1.0, description: '', emotionTriggers: ['pout'] },
    ];

    expect(matchPresetByStageTokens(['happy'], presets)).toBeNull();
    expect(matchPresetByStageTokens(['angry'], presets)?.id).toBe('beta');
    // pout 命中的是 beta，ghost 的 referenceId 为空，不参与路由
    expect(matchPresetByStageTokens(['pout'], presets)?.id).toBe('beta');
    expect(matchPresetByStageTokens([], presets)).toBeNull();
  });
});

describe('Module 5: SentenceChunker.pushTagged / flushTagged', () => {
  it('captures tokens across delta splits without leaking them into the text', () => {
    const chunker = new SentenceChunker({ minChars: 6, maxChars: 45 });
    const out = [
      ...chunker.pushTagged('【hap'),
      ...chunker.pushTagged('py】你好呀哥！'),
      ...chunker.flushTagged(),
    ];

    expect(out).toEqual([{ cleanText: '你好呀哥！', stageTokens: ['happy'] }]);
  });

  it('does not split a short clause early just because the marker was long', () => {
    const chunker = new SentenceChunker({ minChars: 6, maxChars: 45 });
    const out = [...chunker.pushTagged('【excited】嗯。好的呀！'), ...chunker.flushTagged()];

    expect(out.map((chunk) => chunk.cleanText)).toEqual(['嗯。好的呀！']);
    expect(out[0]?.stageTokens).toEqual(['excited']);
  });

  it('drops a trailing orphan marker instead of emitting an empty chunk', () => {
    const chunker = new SentenceChunker({ minChars: 6, maxChars: 45 });
    const pushed = chunker.pushTagged('已经搞定啦！<wink>');
    const flushed = chunker.flushTagged();

    expect(pushed).toEqual([{ cleanText: '已经搞定啦！', stageTokens: [] }]);
    expect(flushed).toEqual([]);
  });

  it('keeps old push()/flush() output identical to the tagged version', () => {
    const a = new SentenceChunker({ minChars: 6, maxChars: 20 });
    const b = new SentenceChunker({ minChars: 6, maxChars: 20 });
    const deltas = ['【微笑】哈', '咯！今天天气真不错。', '<wink>不过这段话稍微有点长了，', '需要按逗号提前分块抢跑才顺畅，对吧？'];

    const plain: string[] = [];
    const tagged: string[] = [];
    for (const d of deltas) {
      plain.push(...a.push(d));
      tagged.push(...b.pushTagged(d).map((chunk) => chunk.cleanText));
    }
    plain.push(...a.flush());
    tagged.push(...b.flushTagged().map((chunk) => chunk.cleanText));

    expect(tagged).toEqual(plain);
  });
});

interface SynthCall {
  text: string;
  referenceId: string;
  speed: number;
}

/**
 * 走真实 outputTap 链路喂一句 pet_say，收集每次合成请求的三个关键字段。
 * 预设 alpha 为当前日常音色，预设 beta 声明了 angry / pout 触发词且语速 1.15。
 */
async function collectPetSayCalls(
  mutate: (cfg: FishVoiceConfigSection) => void,
): Promise<{ calls: SynthCall[]; cfg: FishVoiceConfigSection }> {
  const dir = makeTempDir();
  const cfg = FISH_VOICE.defaults();
  cfg.enabled = true;
  cfg.pauseMs = 0;
  cfg.chunkMinChars = 6;
  cfg.chunkMaxChars = 45;
  cfg.presets = [
    { id: 'alpha', name: 'A', referenceId: 'ref-alpha', speed: 1.0, volume: 1.0, description: '日常' },
    {
      id: 'beta',
      name: 'B',
      referenceId: 'ref-beta',
      speed: 1.15,
      volume: 1.0,
      description: '生气',
      emotionTriggers: ['angry', 'pout'],
    },
  ];
  cfg.activePresetId = 'alpha';
  mutate(cfg);

  const keyStore = new FishKeyStore({ dataDir: dir });
  keyStore.save('sk-fish-emotionSecret1234567');

  const calls: SynthCall[] = [];
  const player: AudioPlayer = {
    isAvailable: () => true,
    stop: () => {},
    play: async () => {},
  };

  const world = new FishVoiceWorld({
    cfg,
    dataDir: dir,
    keyStore,
    persist: () => {},
    player,
    synthImpl: async (req) => {
      calls.push({ text: req.text, referenceId: req.referenceId, speed: req.speed });
      return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
    },
  });

  const tap = world.outputTap()!;
  tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
  tap.onEvent({
    type: 'response.output_item.added',
    sequence_number: 2,
    output_index: 0,
    item: {
      type: 'function_call',
      id: 'fc_emotion',
      call_id: 'call_emotion',
      name: 'pet_say',
      arguments: '',
      status: 'in_progress',
    },
  } as StreamEvent);
  tap.onEvent({
    type: 'response.function_call_arguments.done',
    sequence_number: 3,
    item_id: 'fc_emotion',
    output_index: 0,
    arguments: JSON.stringify({ script: '【angry】谁让你乱改代码的！哼，这句还在生气。' }),
  } as StreamEvent);

  await vi.waitFor(() => {
    expect(calls).toHaveLength(2);
  });
  tap.onRoundEnd?.();
  await world.stop();

  return { calls, cfg };
}

describe('Module 5: emotion tag × voice routing end-to-end', () => {
  it('routes every clause to the triggered preset, tags only the first clause, and keeps activePresetId intact', async () => {
    const { calls, cfg } = await collectPetSayCalls(() => {});

    expect(calls[0]).toEqual({ text: '[angry] 谁让你乱改代码的！', referenceId: 'ref-beta', speed: 1.15 });
    expect(calls[1]?.text).toBe('哼，这句还在生气。');
    expect(calls[1]?.referenceId).toBe('ref-beta');
    expect(calls[1]?.speed).toBe(1.15);
    expect(cfg.activePresetId).toBe('alpha');
  });

  it('drops the inline tag but still routes the voice when enableEmotionTags is off', async () => {
    const { calls } = await collectPetSayCalls((cfg) => {
      cfg.enableEmotionTags = false;
    });

    expect(calls[0]?.text).toBe('谁让你乱改代码的！');
    expect(calls[0]?.referenceId).toBe('ref-beta');
  });

  it('keeps the inline tag but stays on the active preset when enableEmotionPresetSwitch is off', async () => {
    const { calls } = await collectPetSayCalls((cfg) => {
      cfg.enableEmotionPresetSwitch = false;
    });

    expect(calls[0]?.text).toBe('[angry] 谁让你乱改代码的！');
    expect(calls[0]?.referenceId).toBe('ref-alpha');
    expect(calls[0]?.speed).toBe(1.0);
    expect(calls[1]?.referenceId).toBe('ref-alpha');
  });
});
