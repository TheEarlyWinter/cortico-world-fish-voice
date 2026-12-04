import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutputTap, ToolCallContext, WorldHost } from 'cortico/core/types.ts';
import { nullLogger } from 'cortico/core/util.ts';

type StreamEvent = Parameters<OutputTap['onEvent']>[0];
import {
  buildFfplayArgs,
  cleanSpeechText,
  FISH_VOICE,
  FishKeyStore,
  FishVoiceWorld,
  fishTtsUrl,
  JsonStringFieldExtractor,
  MODE_EVENT,
  prewarmFishConnection,
  SentenceChunker,
  StreamSpeaker,
  synthesizeFishAudio,
  synthesizeFishAudioStream,
  validateAudioBuffer,
  type AudioPlayer,
  type PreparedStreamPlayer,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fish-voice-pipe-'));
  tempDirs.push(dir);
  return dir;
}

const VALID_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]); // ID3...
const VALID_WAV = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.alloc(4),
  Buffer.from('WAVE', 'ascii'),
]);

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Module 2: JsonStringFieldExtractor', () => {
  it('extracts target top-level string across arbitrary splits, escapes, and nested fields', () => {
    const json = JSON.stringify({
      meta: { script: 'nested should be ignored', images: ['a.png'] },
      images: ['ignore-me.png'],
      script: '【开心】你好"哥"！\n第一行\\结束\u4e2d😀',
      extra: 'ignored',
    }).replace('中', '\\u4e2d').replace('😀', '\\uD83D\\uDE00');

    const extractor = new JsonStringFieldExtractor('script');
    let out = '';
    for (let i = 0; i < json.length; i += 2) {
      out += extractor.push(json.slice(i, i + 2));
    }

    expect(extractor.hasStarted()).toBe(true);
    expect(extractor.isFinished()).toBe(true);
    expect(out).toBe('【开心】你好"哥"！\n第一行\\结束中😀');
  });
});

describe('Module 2: cleanSpeechText & SentenceChunker', () => {
  it('strips stage markers split across deltas, strips markdown/urls, merges short fragments, and splits long clauses', () => {
    expect(cleanSpeechText('【微笑】**你好** <happy> 看 [这里](https://example.com) https://foo.bar/baz')).toBe(
      '你好 看 这里',
    );

    const chunker = new SentenceChunker({ minChars: 6, maxChars: 20 });
    const chunks: string[] = [];

    const deltas = [
      '【微',
      '笑】哈',
      '咯！', // 太短(<6)，先与下一句合并
      '今天天气真不错。', // 合并后 >=6，立刻吐第一块
      '<wink>不过这段话稍微有点长了，', // 超过 20 字后应在逗号切
      '需要按逗号提前分块抢跑才顺畅，对吧？',
      '【点头】尾句',
    ];

    for (const d of deltas) {
      chunks.push(...chunker.push(d));
    }
    chunks.push(...chunker.flush());

    expect(chunks).toEqual([
      '哈咯！今天天气真不错。',
      '不过这段话稍微有点长了，',
      '需要按逗号提前分块抢跑才顺畅，对吧？',
      '尾句',
    ]);
  });

  it('does not split decimal versions like v4.1 mid-number', () => {
    const chunker = new SentenceChunker({ minChars: 4, maxChars: 45 });
    const chunks = [
      ...chunker.push('我在用 DeepSeek v4.1 模型说话呢。后面还有一句！'),
      ...chunker.flush(),
    ];
    expect(chunks).toEqual([
      '我在用 DeepSeek v4.1 模型说话呢。',
      '后面还有一句！',
    ]);
  });
});

describe('Module 2: synthesizeFishAudio HTTP client', () => {
  it('sends model in HTTP header, guards low->balanced, validates headers, and retries 503 once', async () => {
    expect(fishTtsUrl('https://api.fish.audio/v1/')).toBe('https://api.fish.audio/v1/tts');
    expect(validateAudioBuffer(VALID_MP3, 'mp3')).toBe(true);
    expect(validateAudioBuffer(VALID_WAV, 'wav')).toBe(true);
    expect(validateAudioBuffer(Buffer.from('not-audio'), 'mp3')).toBe(false);

    let calls = 0;
    let seenHeaders: Record<string, string> = {};
    let seenBody: Record<string, unknown> = {};

    const res = await synthesizeFishAudio({
      baseUrl: 'https://api.fish.audio/v1',
      apiKey: 'sk-fish-secretKeyForUnitTesting1234',
      model: 's3-pro-free',
      text: '测试一下。',
      referenceId: '593e597927504ca286bad8838db3f63c',
      format: 'mp3',
      mp3Bitrate: 128,
      latency: 'low' as unknown as 'balanced',
      normalize: true,
      speed: 1.25,
      timeoutMs: 5000,
      fetchImpl: (async (_url, init) => {
        calls += 1;
        seenHeaders = init?.headers as Record<string, string>;
        seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        if (calls === 1) {
          return new Response('server busy', { status: 503 });
        }
        return new Response(VALID_MP3, { status: 200 });
      }) as typeof fetch,
    });

    expect(calls).toBe(2);
    expect(seenHeaders.model).toBe('s3-pro-free');
    expect(seenHeaders.Authorization).toBe('Bearer sk-fish-secretKeyForUnitTesting1234');
    expect(seenBody.latency).toBe('balanced');
    expect(seenBody.prosody).toEqual({ speed: 1.25, volume: 0 });
    expect(seenBody.mp3_bitrate).toBe(128);
    expect(res.audio.equals(VALID_MP3)).toBe(true);
  });

  it('does NOT retry 401/402 and redacts API key from thrown errors', async () => {
    const secret = 'sk-fish-doNotLeak999999999999';
    let calls = 0;

    await expect(
      synthesizeFishAudio({
        baseUrl: 'https://api.fish.audio/v1',
        apiKey: secret,
        model: 's3-pro-free',
        text: '测试鉴权',
        referenceId: 'ref-1',
        format: 'mp3',
        mp3Bitrate: 128,
        latency: 'balanced',
        normalize: true,
        speed: 1.0,
        timeoutMs: 5000,
        fetchImpl: (async () => {
          calls += 1;
          return new Response(JSON.stringify({ message: `bad key ${secret}` }), { status: 401 });
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/Fish Audio HTTP 401: bad key \[redacted\]/);

    expect(calls).toBe(1);
  });
});

describe('Module 2: StreamSpeaker pipelining & hush', () => {
  it('synthesizes chunk 2 while chunk 1 is playing and keeps strict playback order', async () => {
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.pauseMs = 0;

    const events: string[] = [];
    const play1Gate = makeDeferred<void>();

    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => events.push('player.stop'),
      play: async (audio) => {
        const tag = audio.subarray(4).toString('utf8');
        events.push(`play.start:${tag}`);
        if (tag === '1') {
          await play1Gate.promise;
        }
        events.push(`play.end:${tag}`);
      },
    };

    let idx = 0;
    const speaker = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-pipelineSecret123456',
      getEffectiveSpeed: () => 1.0,
      player,
      synthImpl: async (req) => {
        idx += 1;
        const myIdx = idx;
        events.push(`synth:${myIdx}:${req.text}`);
        return {
          audio: Buffer.concat([VALID_MP3.subarray(0, 4), Buffer.from(String(myIdx), 'utf8')]),
          format: 'mp3',
          elapsedMs: 10,
        };
      },
    });

    speaker.enqueue('第一句');
    speaker.enqueue('第二句');
    speaker.enqueue('第三句');

    // 等第 1 句进入播放、同时第 2/3 句在后台完成合成
    await vi.waitFor(() => {
      expect(events).toContain('play.start:1');
      expect(events).toContain('synth:2:第二句');
      expect(events).toContain('synth:3:第三句');
    });

    // 在第 1 句结束前，第 2 句绝不能抢播
    expect(events).not.toContain('play.start:2');

    play1Gate.resolve();
    await vi.waitFor(() => {
      expect(events).toContain('play.end:3');
    });

    const playOrder = events.filter((e) => e.startsWith('play.start:'));
    expect(playOrder).toEqual(['play.start:1', 'play.start:2', 'play.start:3']);
  });

  it('hush() aborts in-flight synthesis, stops playback, and drops queued chunks', async () => {
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.pauseMs = 0;

    const synth2Gate = makeDeferred<void>();
    const played: string[] = [];
    const stopped: boolean[] = [];

    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => stopped.push(true),
      play: async (audio) => {
        played.push(audio.subarray(4).toString('utf8'));
      },
    };

    const speaker = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-hushSecret12345678',
      getEffectiveSpeed: () => 1.0,
      player,
      synthImpl: async (req) => {
        if (req.text === '第二句') {
          await new Promise<void>((resolve, reject) => {
            if (req.signal?.aborted) {
              reject(new Error('aborted'));
              return;
            }
            req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            void synth2Gate.promise.then(resolve);
          });
        }
        return {
          audio: Buffer.concat([VALID_MP3.subarray(0, 4), Buffer.from(req.text, 'utf8')]),
          format: 'mp3',
          elapsedMs: 5,
        };
      },
    });

    speaker.enqueue('第一句');
    speaker.enqueue('第二句');
    speaker.enqueue('第三句');

    await vi.waitFor(() => {
      expect(played).toEqual(['第一句']);
    });

    speaker.hush('user_abort');
    synth2Gate.resolve();
    await new Promise((r) => setTimeout(r, 30));

    expect(stopped.length).toBeGreaterThan(0);
    expect(played).toEqual(['第一句']);
    expect(speaker.getStatus().state).toBe('idle');
    expect(speaker.getStatus().queueDepth).toBe(0);
  });
});

describe('Module 2: FishVoiceWorld.outputTap() end-to-end stream simulation', () => {
  it('streams pet_say and pet_ask, respects speakAsk, and hushes on pet_quiet or onAbort', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.chunkMinChars = 5;
    cfg.chunkMaxChars = 30;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-e2eTapSecret1234567');

    const spoken: string[] = [];
    let stopCount = 0;

    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => {
        stopCount += 1;
      },
      play: async () => {},
    };

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player,
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;
    expect(tap).toBeDefined();

    const makeCallAdded = (id: string, index: number, name: string, args = ''): StreamEvent =>
      ({
        type: 'response.output_item.added',
        sequence_number: index,
        output_index: index,
        item: {
          type: 'function_call',
          id,
          call_id: `call_${id}`,
          name,
          arguments: args,
          status: 'in_progress',
        },
      }) as StreamEvent;

    expect(tap.externalizes?.(makeCallAdded('fc_1', 0, 'pet_say'))).toBe(false);

    tap.onEvent(makeCallAdded('fc_1', 0, 'pet_say'));
    const fullArgs = JSON.stringify({ script: '【歪头】早安呀哥！今天打算写什么代码？' });
    for (let i = 0; i < fullArgs.length; i += 5) {
      tap.onEvent({
        type: 'response.function_call_arguments.delta',
        sequence_number: i + 1,
        item_id: 'fc_1',
        output_index: 0,
        delta: fullArgs.slice(i, i + 5),
      } as StreamEvent);
    }
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 99,
      item_id: 'fc_1',
      output_index: 0,
      arguments: fullArgs,
    } as StreamEvent);

    await vi.waitFor(() => {
      expect(spoken).toEqual(['早安呀哥！', '今天打算写什么代码？']);
    });

    // 非流式降级兜底：arguments.done 直接带完整参数
    tap.onEvent(makeCallAdded('fc_2', 1, 'pet_ask'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 100,
      item_id: 'fc_2',
      output_index: 1,
      arguments: JSON.stringify({ question: '要现在开启流式语音吗？', options: ['开', '关'] }),
    } as StreamEvent);

    await vi.waitFor(() => {
      expect(spoken).toEqual(['早安呀哥！', '今天打算写什么代码？', '要现在开启流式语音吗？']);
    });

    // speakAsk=false 时跳过 pet_ask
    cfg.speakAsk = false;
    tap.onEvent(makeCallAdded('fc_3', 2, 'pet_ask'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 101,
      item_id: 'fc_3',
      output_index: 2,
      arguments: JSON.stringify({ question: '这句不该被念出来。', options: ['好'] }),
    } as StreamEvent);
    await new Promise((r) => setTimeout(r, 20));
    expect(spoken).toHaveLength(3);

    // pet_quiet 与 onAbort 都会触发 hush
    const stopsBefore = stopCount;
    tap.onEvent(makeCallAdded('fc_4', 3, 'pet_quiet', '{}'));
    expect(stopCount).toBeGreaterThan(stopsBefore);

    const stopsAfterQuiet = stopCount;
    tap.onAbort?.('user_interrupted');
    expect(stopCount).toBeGreaterThan(stopsAfterQuiet);
  });
});

describe('Module 5 upgrade: true HTTP streaming -> ffplay pipe', () => {
  it('buildFfplayArgs includes low-latency flags and optional volume filter', () => {
    const mp3Args = buildFfplayArgs('mp3', 1.0);
    expect(mp3Args).toContain('-fflags');
    expect(mp3Args).toContain('nobuffer');
    expect(mp3Args).toContain('-probesize');
    expect(mp3Args).not.toContain('-af');

    const wavArgs = buildFfplayArgs('wav', 1.4);
    expect(wavArgs).toContain('-af');
    expect(wavArgs).toContain('volume=1.4');
    expect(wavArgs).toContain('0');
  });

  it('synthesizeFishAudioStream resolves immediately on first valid chunk before body finishes and retries 503', async () => {
    const secret = 'sk-fish-streamSecret1234567890';
    const tailGate = makeDeferred<void>();
    let calls = 0;
    let seenHeaders: Record<string, string> = {};

    const streamRes = await synthesizeFishAudioStream({
      baseUrl: 'https://api.fish.audio/v1',
      apiKey: secret,
      model: 's3-pro-free',
      text: '真流式首包直出',
      referenceId: 'ref-stream',
      format: 'mp3',
      mp3Bitrate: 128,
      latency: 'low' as unknown as 'balanced',
      normalize: true,
      speed: 1.0,
      timeoutMs: 5000,
      fetchImpl: (async (_url, init) => {
        calls += 1;
        seenHeaders = init?.headers as Record<string, string>;
        if (calls === 1) {
          return new Response(`temp error ${secret}`, { status: 503 });
        }
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(VALID_MP3);
            await tailGate.promise;
            controller.enqueue(Buffer.from('TAIL-CHUNK'));
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      }) as typeof fetch,
    });

    expect(calls).toBe(2);
    expect(seenHeaders.model).toBe('s3-pro-free');

    // 在第二块还没吐出来前，流迭代器就必须已经能拿到第一块合法 MP3 头
    const received: Buffer[] = [];
    const iter = streamRes.stream[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    received.push(first.value);
    expect(first.value.equals(VALID_MP3)).toBe(true);

    tailGate.resolve();
    while (true) {
      const n = await iter.next();
      if (n.done) break;
      received.push(n.value);
    }
    expect(Buffer.concat(received).toString('utf8')).toContain('TAIL-CHUNK');

    // 401 不重试且密钥脱敏
    await expect(
      synthesizeFishAudioStream({
        baseUrl: 'https://api.fish.audio/v1',
        apiKey: secret,
        model: 's3-pro-free',
        text: '坏密钥',
        referenceId: 'ref-stream',
        format: 'mp3',
        mp3Bitrate: 128,
        latency: 'balanced',
        normalize: true,
        speed: 1.0,
        timeoutMs: 5000,
        fetchImpl: (async () => new Response(`auth failed ${secret}`, { status: 401 })) as typeof fetch,
      }),
    ).rejects.toThrow(/Fish Audio HTTP 401: auth failed \[redacted\]/);
  });

  it('StreamSpeaker starts playStream before Chunk #1 HTTP stream finishes, then prefetches Chunk #2', async () => {
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.pauseMs = 0;

    const events: string[] = [];
    const chunk1TailGate = makeDeferred<void>();

    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => events.push('player.stop'),
      play: async (audio) => {
        events.push(`play.buf:${audio.subarray(4).toString('utf8')}`);
      },
      playStream: async (stream) => {
        events.push('playStream.enter');
        for await (const c of stream) {
          events.push(`playStream.chunk:${c.toString('utf8')}`);
        }
        events.push('playStream.exit');
      },
    };

    const speaker = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-hybridStreamKey123456',
      getEffectiveSpeed: () => 1.0,
      player,
      synthStreamImpl: async (req) => {
        events.push(`synthStream.first:${req.text}`);
        return {
          format: 'mp3',
          firstByteMs: 18,
          startedAt: Date.now(),
          stream: {
            async *[Symbol.asyncIterator]() {
              yield Buffer.from('ID3-A');
              await chunk1TailGate.promise;
              yield Buffer.from('-B');
            },
          },
        };
      },
      synthImpl: async (req) => {
        events.push(`synthBuf:${req.text}`);
        return {
          audio: Buffer.concat([VALID_MP3.subarray(0, 4), Buffer.from(req.text, 'utf8')]),
          format: 'mp3',
          elapsedMs: 12,
        };
      },
    });

    speaker.enqueue('首句流式直出');
    speaker.enqueue('次句后台预取');

    // 首句流还没结束，playStream 就必须已经开始消费第一块数据，且第 2 句还不能抢跑 HTTP
    await vi.waitFor(() => {
      expect(events).toContain('playStream.chunk:ID3-A');
    });
    expect(events).not.toContain('synthBuf:次句后台预取');

    chunk1TailGate.resolve();
    await vi.waitFor(() => {
      expect(events).toContain('play.buf:次句后台预取');
    });

    expect(speaker.getStatus().lastFirstByteMs).toBe(18);
  });

  it('hush() mid-stream immediately aborts streaming synthesis and stops playStream', async () => {
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.pauseMs = 0;

    const hangGate = makeDeferred<void>();
    let stopped = 0;
    let streamAborted = false;

    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => {
        stopped += 1;
      },
      play: async () => {},
      playStream: async (stream, opts) => {
        for await (const _chunk of stream) {
          if (opts.signal?.aborted) break;
        }
      },
    };

    const speaker = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-midHushSecret123456',
      getEffectiveSpeed: () => 1.0,
      player,
      synthStreamImpl: async (req) => ({
        format: 'mp3',
        firstByteMs: 9,
        startedAt: Date.now(),
        stream: {
          async *[Symbol.asyncIterator]() {
            yield VALID_MP3;
            await new Promise<void>((resolve) => {
              req.signal?.addEventListener(
                'abort',
                () => {
                  streamAborted = true;
                  resolve();
                },
                { once: true },
              );
              void hangGate.promise.then(resolve);
            });
          },
        },
      }),
      synthImpl: async () => {
        throw new Error('should not synthesize queued chunk after hush');
      },
    });

    speaker.enqueue('正在流式播放的第一句');
    speaker.enqueue('不该再合成的第二句');

    await new Promise((r) => setTimeout(r, 25));
    speaker.hush('mid_stream_interrupt');

    await vi.waitFor(() => {
      expect(streamAborted).toBe(true);
    });
    hangGate.resolve();
    expect(stopped).toBeGreaterThan(0);
    expect(speaker.getStatus().state).toBe('idle');
    expect(speaker.getStatus().queueDepth).toBe(0);
  });

  it('prewarmFishConnection sends HEAD .../tts and never throws on 405 or network error', async () => {
    let seenMethod = '';
    let seenUrl = '';
    let cancelledBody = false;

    const ok = await prewarmFishConnection({
      baseUrl: 'https://api.fish.audio/v1/',
      timeoutMs: 2000,
      fetchImpl: (async (url, init) => {
        seenUrl = String(url);
        seenMethod = String(init?.method ?? '');
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelledBody = true;
          },
        });
        return new Response(body, { status: 405 });
      }) as typeof fetch,
    });

    expect(ok).toBe(true);
    expect(seenMethod).toBe('HEAD');
    expect(seenUrl).toBe('https://api.fish.audio/v1/tts');
    expect(cancelledBody).toBe(true);

    const fail = await prewarmFishConnection({
      baseUrl: 'https://api.fish.audio/v1',
      fetchImpl: (async () => {
        throw new Error('ECONNRESET');
      }) as typeof fetch,
    });
    expect(fail).toBe(false);
  });

  it('outputTap() triggers speaker.prewarm on response.created and respects cooldown', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-prewarmTestKey12345678');

    let prewarmCalls = 0;
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      prewarmCooldownMs: 15_000,
      prewarmImpl: async () => {
        prewarmCalls += 1;
        return true;
      },
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async () => ({ audio: VALID_MP3, format: 'mp3', elapsedMs: 5 }),
    });

    const tap = world.outputTap()!;
    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    tap.onEvent({ type: 'response.in_progress', sequence_number: 2 } as unknown as StreamEvent);
    tap.onEvent({
      type: 'response.output_item.added',
      sequence_number: 3,
      output_index: 0,
      item: {
        type: 'function_call',
        id: 'fc_prewarm',
        call_id: 'call_prewarm',
        name: 'pet_say',
        arguments: '',
        status: 'in_progress',
      },
    } as StreamEvent);

    await vi.waitFor(() => {
      expect(prewarmCalls).toBe(1);
    });
    // 冷却窗口内重复事件不会重复发送 HEAD
    tap.onEvent({ type: 'response.created', sequence_number: 4 } as unknown as StreamEvent);
    await new Promise((r) => setTimeout(r, 15));
    expect(prewarmCalls).toBe(1);

    // 禁用状态不触发预热
    cfg.enabled = false;
    world.getSpeaker().prewarm('disabled_check');
    await new Promise((r) => setTimeout(r, 15));
    expect(prewarmCalls).toBe(1);
  });

  it('StreamSpeaker pre-spawns player concurrently before synthStreamImpl resolves and cancels on error or hush', async () => {
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.pauseMs = 0;

    // 场景 A：prepareStream 在 synthStreamImpl resolve 之前就已经被调用，随后 feed 成功消费流
    const events: string[] = [];
    const synthGate = makeDeferred<void>();
    let cancelledA = 0;

    const playerA: AudioPlayer = {
      isAvailable: () => true,
      stop: () => events.push('stop'),
      play: async () => {},
      prepareStream: (): PreparedStreamPlayer => {
        events.push('prepareStream');
        return {
          feed: async (stream) => {
            events.push('feed.start');
            for await (const c of stream) {
              events.push(`feed.chunk:${c.toString('utf8')}`);
            }
            events.push('feed.end');
          },
          cancel: () => {
            cancelledA += 1;
            events.push('prepare.cancel');
          },
        };
      },
    };

    const speakerA = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-prespawnSuccess123456',
      getEffectiveSpeed: () => 1.0,
      player: playerA,
      synthStreamImpl: async () => {
        events.push('synthStream.begin');
        await synthGate.promise;
        events.push('synthStream.resolved');
        return {
          format: 'mp3',
          firstByteMs: 11,
          startedAt: Date.now(),
          stream: {
            async *[Symbol.asyncIterator]() {
              yield VALID_MP3;
            },
          },
        };
      },
    });

    speakerA.enqueue('并发预拉起第一句');
    await vi.waitFor(() => {
      expect(events).toContain('prepareStream');
      expect(events).toContain('synthStream.begin');
    });
    expect(events).not.toContain('synthStream.resolved');
    expect(events.indexOf('prepareStream')).toBeLessThan(events.indexOf('synthStream.resolved') === -1 ? 999 : events.indexOf('synthStream.resolved'));

    synthGate.resolve();
    await vi.waitFor(() => {
      expect(events).toContain('feed.end');
    });
    expect(cancelledA).toBe(0);

    // 场景 B：synthStreamImpl 抛错 -> 自动 cancel 预拉起进程
    let cancelledOnErr = 0;
    const speakerB = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-prespawnErr12345678',
      getEffectiveSpeed: () => 1.0,
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
        prepareStream: () => ({
          feed: async () => {},
          cancel: () => {
            cancelledOnErr += 1;
          },
        }),
      },
      synthStreamImpl: async () => {
        throw new Error('HTTP 500');
      },
    });
    speakerB.enqueue('合成出错取消预拉起');
    await vi.waitFor(() => {
      expect(cancelledOnErr).toBe(1);
    });

    // 场景 C：synthStreamImpl 等待期间 hush() -> 立即 cancel 预拉起进程
    let cancelledOnHush = 0;
    const hangGate = makeDeferred<void>();
    const speakerC = new StreamSpeaker({
      getConfig: () => cfg,
      getApiKey: () => 'sk-fish-prespawnHush123456',
      getEffectiveSpeed: () => 1.0,
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
        prepareStream: () => ({
          feed: async () => {},
          cancel: () => {
            cancelledOnHush += 1;
          },
        }),
      },
      synthStreamImpl: async (req) => {
        await new Promise<void>((resolve, reject) => {
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          void hangGate.promise.then(resolve);
        });
        return {
          format: 'mp3',
          firstByteMs: 5,
          startedAt: Date.now(),
          stream: { async *[Symbol.asyncIterator]() {} },
        };
      },
    });
    speakerC.enqueue('等待期间打断');
    await new Promise((r) => setTimeout(r, 15));
    speakerC.hush('cancel_prespawn');
    hangGate.resolve();
    await vi.waitFor(() => {
      expect(cancelledOnHush).toBe(1);
    });
  });
});

describe('Module 6: Audio-Bubble Sync Mode (syncBubble)', () => {
  const dummyCtx: ToolCallContext = {
    role: 'main',
    log: nullLogger(),
  };

  const makeCallAdded = (id: string, index: number, name: string, args = ''): StreamEvent =>
    ({
      type: 'response.output_item.added',
      sequence_number: index,
      output_index: index,
      item: {
        type: 'function_call',
        id,
        call_id: `call_${id}`,
        name,
        arguments: args,
        status: 'in_progress',
      },
    }) as StreamEvent;

  it('happy path (syncBubble=true): blocks fish_speak until first audio chunk starts, then deduplicates pet_say', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-syncHappy1234567890');

    const firstByteGate = makeDeferred<void>();
    const spoken: string[] = [];
    const events: string[] = [];

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
        prepareStream: () => ({
          feed: async (stream) => {
            for await (const c of stream) {
              events.push(`feed:${c.toString('utf8')}`);
            }
          },
          cancel: () => {},
        }),
      },
      synthStreamImpl: async (req) => {
        spoken.push(req.text);
        events.push(`synth.begin:${req.text}`);
        await firstByteGate.promise;
        events.push(`synth.firstByte:${req.text}`);
        return {
          format: 'mp3',
          firstByteMs: 25,
          startedAt: Date.now(),
          stream: {
            async *[Symbol.asyncIterator]() {
              yield VALID_MP3;
            },
          },
        };
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;
    const speakTool = world.tools().find((t) => t.name === 'fish_speak')!;

    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_speak', 0, 'fish_speak'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 2,
      item_id: 'fc_speak',
      output_index: 0,
      arguments: JSON.stringify({ text: '哥，这次声音和气泡一起出来啦！' }),
    } as StreamEvent);

    // 紧接着同一轮里的 pet_say（流式事件）与 onRoundEnd 先发生
    tap.onEvent(makeCallAdded('fc_say', 1, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 3,
      item_id: 'fc_say',
      output_index: 1,
      arguments: JSON.stringify({ script: '哥，这次声音和气泡一起出来啦！' }),
    } as StreamEvent);
    tap.onRoundEnd?.();

    // 在首帧音频还没到时，调用 fish_speak 必须阻塞等待
    let speakDone = false;
    const speakPromise = speakTool
      .handler({ text: '哥，这次声音和气泡一起出来啦！' }, dummyCtx)
      .then((res) => {
        speakDone = true;
        return res;
      });

    await vi.waitFor(() => {
      expect(events).toContain('synth.begin:哥，这次声音和气泡一起出来啦！');
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(speakDone).toBe(false);

    // 放行首帧音频，fish_speak 立刻解锁放行后续 pet_say
    firstByteGate.resolve();
    const res = await speakPromise;
    expect(speakDone).toBe(true);
    expect(res).toContain('已同步开播：「哥，这次声音和气泡一起出来啦！」');

    // 只合成朗读一次，没有因为后面的 pet_say 重复念第二遍
    expect(spoken).toEqual(['哥，这次声音和气泡一起出来啦！']);
  });

  it('fallback (syncBubble=true): still speaks pet_say if model forgets to call fish_speak', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-syncFallback123456');

    const spoken: string[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;
    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_only_say', 0, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 2,
      item_id: 'fc_only_say',
      output_index: 0,
      arguments: JSON.stringify({ script: '忘了调前置工具也要照常念出来。' }),
    } as StreamEvent);

    await vi.waitFor(() => {
      expect(spoken).toEqual(['忘了调前置工具也要照常念出来。']);
    });
  });

  it('inverted order (syncBubble=true): pet_say before identical fish_speak speaks once without duplicating', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-syncInvert1234567');

    const spoken: string[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;
    const speakTool = world.tools().find((t) => t.name === 'fish_speak')!;

    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    // 模型先把顺序弄反：先发了 pet_say
    tap.onEvent(makeCallAdded('fc_say_first', 0, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 2,
      item_id: 'fc_say_first',
      output_index: 0,
      arguments: JSON.stringify({ script: '这句倒序发出来了。' }),
    } as StreamEvent);

    // 紧接着又在 outputTap 与 tool handler 收到同文案的 fish_speak
    tap.onEvent(makeCallAdded('fc_speak_late', 1, 'fish_speak'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 3,
      item_id: 'fc_speak_late',
      output_index: 1,
      arguments: JSON.stringify({ text: '这句倒序发出来了。' }),
    } as StreamEvent);

    const speakRes = await speakTool.handler({ text: '这句倒序发出来了。' }, dummyCtx);
    expect(typeof speakRes).toBe('string');

    await vi.waitFor(() => {
      expect(spoken).toEqual(['这句倒序发出来了。']);
    });
    // 确保不会出现第 2 条重复合成
    await new Promise((r) => setTimeout(r, 20));
    expect(spoken).toHaveLength(1);
  });

  it('turbo mode (syncBubble=false): fish_speak returns immediately without speaking and pet_say speaks via outputTap', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = false;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-syncTurboOff12345');

    const spoken: string[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;
    const speakTool = world.tools().find((t) => t.name === 'fish_speak')!;

    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_ignored_speak', 0, 'fish_speak'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 2,
      item_id: 'fc_ignored_speak',
      output_index: 0,
      arguments: JSON.stringify({ text: '极速模式下这句该跳过。' }),
    } as StreamEvent);

    const res = await speakTool.handler({ text: '极速模式下这句该跳过。' }, dummyCtx);
    expect(res).toContain('未开启音画同步模式');
    expect(spoken).toEqual([]);

    tap.onEvent(makeCallAdded('fc_turbo_say', 1, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 3,
      item_id: 'fc_turbo_say',
      output_index: 1,
      arguments: JSON.stringify({ script: '极速模式照常秒念。' }),
    } as StreamEvent);

    await vi.waitFor(() => {
      expect(spoken).toEqual(['极速模式照常秒念。']);
    });
  });

  it('drift audit (syncBubble=true): ignores punctuation/tag differences, pushes MODE_EVENT on rewrite without double-speaking', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-driftAudit123456789');

    const spoken: string[] = [];
    const pushedEvents: Array<{ event: { type: string; text?: string }; opts?: { trigger?: string } }> = [];

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    await world.start({
      pushEvent: (async (e, opts) => {
        pushedEvents.push({ event: e, opts });
        return { ...e, cursor: 1, origin: 'internal' } as never;
      }) as WorldHost['pushEvent'],
    } as unknown as WorldHost);

    try {
      const tap = world.outputTap()!;

      // Turn 1: 只有标点和表情动作标记不同，正文一致 -> 不应误报纠偏
      tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
      tap.onEvent(makeCallAdded('fc_s1', 0, 'fish_speak'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 2,
        item_id: 'fc_s1',
        output_index: 0,
        arguments: JSON.stringify({ text: '第一夜过了，7号被刀，我用解药救了。' }),
      } as StreamEvent);
      tap.onEvent(makeCallAdded('fc_p1', 1, 'pet_say'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 3,
        item_id: 'fc_p1',
        output_index: 1,
        arguments: JSON.stringify({ script: '【happy】第一夜过了<smug>7号被刀,我用解药救了!' }),
      } as StreamEvent);
      tap.onRoundEnd?.();

      await vi.waitFor(() => {
        expect(spoken).toEqual(['第一夜过了，7号被刀，我用解药救了。']);
      });
      expect(pushedEvents).toHaveLength(0);

      // Turn 2: 模型又擅自改词并扩写尾巴 -> 推送 piggyback 偏离纠偏事件，且 pet_say 仍不重复合成
      tap.onEvent({ type: 'response.created', sequence_number: 4 } as unknown as StreamEvent);
      tap.onEvent(makeCallAdded('fc_s2', 0, 'fish_speak'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 5,
        item_id: 'fc_s2',
        output_index: 0,
        arguments: JSON.stringify({ text: '女巫。行，药在手，先别急。' }),
      } as StreamEvent);
      tap.onEvent(makeCallAdded('fc_p2', 1, 'pet_say'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 6,
        item_id: 'fc_p2',
        output_index: 1,
        arguments: JSON.stringify({ script: '【thinking】我摸到女巫,一瓶解药一瓶毒药<smug>先看谁被刀。' }),
      } as StreamEvent);
      tap.onRoundEnd?.();

      await vi.waitFor(() => {
        expect(spoken).toEqual(['第一夜过了，7号被刀，我用解药救了。', '女巫。行，药在手，先别急。']);
        expect(pushedEvents).toHaveLength(1);
      });
      expect(pushedEvents[0]?.event.type).toBe(MODE_EVENT);
      expect(pushedEvents[0]?.opts?.trigger).toBe('piggyback');
      expect(pushedEvents[0]?.event.text).toContain('台词偏离纠偏');
      expect(pushedEvents[0]?.event.text).toContain('女巫。行，药在手，先别急。');
      expect(pushedEvents[0]?.event.text).toContain('我摸到女巫,一瓶解药一瓶毒药先看谁被刀。');

      await new Promise((r) => setTimeout(r, 20));
      expect(spoken).toHaveLength(2);
    } finally {
      await world.stop();
    }
  });

  it('two-round split (syncBubble=true): fish_speak in Round 1 + pet_say in Round 2 speaks ONCE and nudges single-round emission', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.enableEmotionTags = false;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-twoRoundSplit123456');

    const spoken: string[] = [];
    const pushedEvents: Array<{ event: { type: string; text?: string }; opts?: { trigger?: string } }> = [];

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    await world.start({
      pushEvent: (async (e, opts) => {
        pushedEvents.push({ event: e, opts });
        return { ...e, cursor: 1, origin: 'internal' } as never;
      }) as WorldHost['pushEvent'],
    } as unknown as WorldHost);

    try {
      const tap = world.outputTap()!;
      const speakTool = world.tools().find((t) => t.name === 'fish_speak')!;

      // Round 1: 模型只发 fish_speak，等回执
      tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
      tap.onEvent(makeCallAdded('fc_r1_speak', 0, 'fish_speak'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 2,
        item_id: 'fc_r1_speak',
        output_index: 0,
        arguments: JSON.stringify({ text: '来了来了，刚下完一盘棋呢。' }),
      } as StreamEvent);
      tap.onRoundEnd?.();
      await speakTool.handler({ text: '来了来了，刚下完一盘棋呢。' }, dummyCtx);

      // Round 2: 同一 Turn 的第二轮（新的 response.created），模型再发同文案 pet_say
      tap.onEvent({ type: 'response.created', sequence_number: 3 } as unknown as StreamEvent);
      tap.onEvent(makeCallAdded('fc_r2_say', 0, 'pet_say'));
      tap.onEvent({
        type: 'response.function_call_arguments.done',
        sequence_number: 4,
        item_id: 'fc_r2_say',
        output_index: 0,
        arguments: JSON.stringify({ script: '【pout】来了来了，刚下完一盘棋呢。' }),
      } as StreamEvent);
      tap.onRoundEnd?.();
      world.onTurnEnded();

      await vi.waitFor(() => {
        expect(spoken).toEqual(['来了来了，刚下完一盘棋呢。']);
        expect(pushedEvents).toHaveLength(1);
      });
      expect(pushedEvents[0]?.event.type).toBe(MODE_EVENT);
      expect(pushedEvents[0]?.opts?.trigger).toBe('piggyback');
      expect(pushedEvents[0]?.event.text).toContain('拆成了两轮调用');

      await new Promise((r) => setTimeout(r, 25));
      expect(spoken).toHaveLength(1);
    } finally {
      await world.stop();
    }
  });

  it('onTurnEnded() prevents false mute on different text while deduplicating immediate identical orphan pet_say once', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    cfg.syncBubble = true;
    cfg.enableEmotionTags = false;
    cfg.pauseMs = 0;

    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-turnBoundary123456');

    const spoken: string[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player: {
        isAvailable: () => true,
        stop: () => {},
        play: async () => {},
      },
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 5 };
      },
    });

    const tap = world.outputTap()!;

    // Turn 1: 只调了 fish_speak（忘了 pet_say），然后 Turn 结束
    tap.onEvent({ type: 'response.created', sequence_number: 1 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_t1', 0, 'fish_speak'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 2,
      item_id: 'fc_t1',
      output_index: 0,
      arguments: JSON.stringify({ text: '第一句没配气泡的语音。' }),
    } as StreamEvent);
    tap.onRoundEnd?.();
    world.onTurnEnded();

    await vi.waitFor(() => {
      expect(spoken).toEqual(['第一句没配气泡的语音。']);
    });

    // Turn 2: 若下一轮马上发完全一样的 pet_say，一次性去重不重念；不同台词照常朗读
    tap.onEvent({ type: 'response.created', sequence_number: 3 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_t2_dup', 0, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 4,
      item_id: 'fc_t2_dup',
      output_index: 0,
      arguments: JSON.stringify({ script: '第一句没配气泡的语音。' }),
    } as StreamEvent);
    tap.onEvent(makeCallAdded('fc_t2_new', 1, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 5,
      item_id: 'fc_t2_new',
      output_index: 1,
      arguments: JSON.stringify({ script: '这句新台词不能被误静音。' }),
    } as StreamEvent);
    tap.onRoundEnd?.();
    world.onTurnEnded();

    await vi.waitFor(() => {
      expect(spoken).toEqual(['第一句没配气泡的语音。', '这句新台词不能被误静音。']);
    });

    // Turn 3: 一次性去重记录已消费，之后再主动说同样的话应正常发声
    tap.onEvent({ type: 'response.created', sequence_number: 6 } as unknown as StreamEvent);
    tap.onEvent(makeCallAdded('fc_t3_again', 0, 'pet_say'));
    tap.onEvent({
      type: 'response.function_call_arguments.done',
      sequence_number: 7,
      item_id: 'fc_t3_again',
      output_index: 0,
      arguments: JSON.stringify({ script: '第一句没配气泡的语音。' }),
    } as StreamEvent);
    tap.onRoundEnd?.();

    await vi.waitFor(() => {
      expect(spoken).toEqual([
        '第一句没配气泡的语音。',
        '这句新台词不能被误静音。',
        '第一句没配气泡的语音。',
      ]);
    });
  });
});
