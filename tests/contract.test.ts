import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolCallContext } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';
import {
  clampSpeed,
  clampVolume,
  configGroups,
  FISH_VOICE,
  FISH_VOICE_DEFAULTS,
  FishKeyStore,
  FishVoiceWorld,
  maskKey,
  MASTER_ENV,
  normalizeLatency,
  normalizeMp3Bitrate,
  redactKey,
  resolveActivePreset,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fish-voice-test-'));
  tempDirs.push(dir);
  return dir;
}

const dummyCtx: ToolCallContext = {
  role: 'main',
  log: nullLogger(),
};

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Module 1: config & definition contract', () => {
  it('FISH_VOICE.defaults() returns independent fresh clones with expected defaults', () => {
    const a = FISH_VOICE.defaults();
    const b = FISH_VOICE.defaults();

    expect(a.enabled).toBe(false);
    expect(a.baseUrl).toBe('https://api.fish.audio/v1');
    expect(a.model).toBe('s3-pro-free');
    expect(a.latency).toBe('balanced');
    expect(a.format).toBe('mp3');
    expect(a.mp3Bitrate).toBe(64);
    expect(a.syncBubble).toBe(false);
    expect(a.activePresetId).toBe('yinshui');
    expect(a.presets[0]?.referenceId).toBe('593e597927504ca286bad8838db3f63c');

    a.presets[0]!.name = 'mutated';
    a.model = 'other';
    expect(b.presets[0]!.name).toBe('尹水（默认）');
    expect(b.model).toBe('s3-pro-free');
  });

  it('normalizeLatency downgrades low and invalid latency values to balanced', () => {
    expect(normalizeLatency('s3-pro-free', 'low')).toBe('balanced');
    expect(normalizeLatency('s3-pro-free', 'LOW')).toBe('balanced');
    expect(normalizeLatency('s3-pro-free', 'unknown')).toBe('balanced');
    expect(normalizeLatency('s3-pro-free', 'normal')).toBe('normal');
  });

  it('clamps speed and volume safely', () => {
    expect(clampSpeed(0.1)).toBe(0.5);
    expect(clampSpeed(3.0)).toBe(2.0);
    expect(clampSpeed(Number.NaN)).toBe(1.0);
    expect(clampVolume(-1)).toBe(0.0);
    expect(clampVolume(5)).toBe(2.0);
    expect(clampVolume(Number.POSITIVE_INFINITY)).toBe(1.0);
  });

  it('resolveActivePreset selects active preset or falls back to first valid preset', () => {
    const cfg = structuredClone(FISH_VOICE_DEFAULTS);
    cfg.presets.push({
      id: 'story',
      name: '讲故事',
      referenceId: 'ref-story-001',
      speed: 0.9,
      volume: 1.1,
      description: '温和慢速',
    });

    cfg.activePresetId = 'story';
    expect(resolveActivePreset(cfg)?.id).toBe('story');

    cfg.activePresetId = 'non-existent';
    expect(resolveActivePreset(cfg)?.id).toBe('yinshui');

    cfg.presets = [{ id: 'empty', name: '空', referenceId: '   ', speed: 1, volume: 1, description: '' }];
    expect(resolveActivePreset(cfg)).toBeNull();
  });

  it('normalizeMp3Bitrate snaps values cleanly to 64, 128, or 192', () => {
    expect(normalizeMp3Bitrate(64)).toBe(64);
    expect(normalizeMp3Bitrate(96)).toBe(64);
    expect(normalizeMp3Bitrate(128)).toBe(128);
    expect(normalizeMp3Bitrate(192)).toBe(192);
    expect(normalizeMp3Bitrate(Number.NaN)).toBe(64);
  });

  it('configGroups exposes service and stream schemas in zh and en', () => {
    const zh = configGroups('zh');
    expect(zh).toHaveLength(2);
    expect(zh[0]?.schema.properties['worlds.fish-voice.mp3Bitrate']).toMatchObject({
      type: 'integer',
      minimum: 64,
      maximum: 192,
      multipleOf: 64,
    });
    expect(zh[1]?.schema.properties['worlds.fish-voice.syncBubble']).toMatchObject({
      type: 'boolean',
    });
    expect(configGroups('en')).toHaveLength(2);
  });
});

describe('Module 1: FishKeyStore & redaction', () => {
  it('round-trips via host secret/storeSecret callbacks and masks/redacts keys', () => {
    const dir = makeTempDir();
    const env = new Map<string, string>();
    const store = new FishKeyStore({
      dataDir: dir,
      secret: (name) => env.get(name) ?? '',
      storeSecret: (name, value) => {
        env.set(name, value);
      },
    });

    expect(store.has()).toBe(false);
    expect(store.read()).toBeNull();

    const sampleKey = 'sk-fish-testKeyValue1234567890abcd';
    const masked = store.save(sampleKey);
    expect(masked).toBe('sk-f…abcd');
    expect(maskKey('short')).toBe('********');
    expect(env.has(MASTER_ENV)).toBe(true);
    expect(store.has()).toBe(true);
    expect(store.read()).toBe(sampleKey);
    expect(store.mask()).toBe('sk-f…abcd');

    const rawBin = readFileSync(store.file());
    expect(rawBin.subarray(0, 4).toString('utf8')).toBe('FV01');
    expect(rawBin.toString('utf8')).not.toContain(sampleKey);

    expect(redactKey(`failed for ${sampleKey} and sk-fish-another999`, sampleKey)).toBe(
      'failed for [redacted] and [redacted]',
    );

    store.clear();
    expect(store.has()).toBe(false);
    expect(store.read()).toBeNull();
  });

  it('falls back to local master.key when storeSecret throws and rejects tampered ciphertext', () => {
    const dir = makeTempDir();
    const store = new FishKeyStore({
      dataDir: dir,
      secret: () => '',
      storeSecret: () => {
        throw new Error('readonly env');
      },
    });

    const sampleKey = 'sk-fish-fallbackMaster987654321';
    store.save(sampleKey);
    expect(existsSync(join(dir, 'secrets', 'master.key'))).toBe(true);

    // Re-open with a fresh FishKeyStore instance (no in-memory master cache)
    const reopened = new FishKeyStore({ dataDir: dir });
    expect(reopened.read()).toBe(sampleKey);

    // Tamper ciphertext byte
    const file = store.file();
    const tampered = Buffer.from(readFileSync(file));
    tampered[tampered.length - 1] ^= 0xff;
    writeFileSync(file, tampered);
    expect(() => reopened.read()).toThrow(/解密失败/);
  });
});

describe('Module 1: FishVoiceWorld tools & envPromptVars', () => {
  it('returns null envPromptVars when disabled, and formatted vars when enabled', () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    const keyStore = new FishKeyStore({ dataDir: dir });
    const persisted: unknown[] = [];

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: (patch) => persisted.push(patch),
    });

    expect(world.envPromptVars()).toBeNull();

    cfg.enabled = true;
    expect(world.envPromptVars()).toEqual({
      'fishVoice.active': '尹水（默认） (yinshui, 语速 1x)',
      'fishVoice.presets': 'yinshui=尹水（默认）(默认日常聊天音色)',
      'fishVoice.state': '未配置密钥或音色',
      'fishVoice.mode': '极速抢跑模式（直接调 pet_say，不要调 fish_speak）',
    });

    cfg.syncBubble = true;
    expect(world.envPromptVars()?.['fishVoice.mode']).toBe('音画同步模式（先调 fish_speak，紧跟 pet_say）');

    keyStore.save('sk-fish-1234567890abcdef');
    expect(world.envPromptVars()?.['fishVoice.state']).toBe('就绪 (s3-pro-free)');
  });

  it('handles fish_voice_switch list, select, invalid preset, and hush', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.presets.push({
      id: 'hiss',
      name: '哈气傲娇',
      referenceId: 'ref-hiss-001',
      speed: 1.15,
      volume: 1.0,
      description: '微快语速',
    });
    const keyStore = new FishKeyStore({ dataDir: dir });
    const persisted: unknown[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: (patch) => persisted.push(patch),
    });

    const tool = world.tools()[0]!;
    expect(tool.name).toBe('fish_voice_switch');
    expect(world.tools().map((t) => t.name)).toEqual(['fish_voice_switch', 'fish_speak']);

    const listRes = await tool.handler({ action: 'list' }, dummyCtx);
    expect(typeof listRes).toBe('string');
    expect(listRes).toContain('yinshui: 尹水（默认）');
    expect(listRes).toContain('hiss: 哈气傲娇');

    const selectRes = await tool.handler({ action: 'select', presetId: 'hiss', speed: 1.3 }, dummyCtx);
    expect(selectRes).toContain('哈气傲娇');
    expect(selectRes).toContain('1.3x');
    expect(cfg.activePresetId).toBe('hiss');
    expect(persisted).toContainEqual({ activePresetId: 'hiss' });

    const badRes = await tool.handler({ action: 'select', presetId: 'missing' }, dummyCtx);
    expect(badRes).toMatchObject({ failed: true });

    const hushRes = await tool.handler({ action: 'hush' }, dummyCtx);
    expect(hushRes).toBe('已执行静音。');
    expect(world.outputTap()).toBeDefined();
    cfg.enabled = false;
    expect(world.outputTap()).toBeUndefined();
  });
});
