import {
  clampSpeed,
  clampVolume,
  normalizeLatency,
  resolveActivePreset,
  type FishAudioFormat,
  type FishVoiceConfigSection,
  type FishVoicePreset,
} from './config.ts';
import {
  prewarmFishConnection,
  synthesizeFishAudio,
  synthesizeFishAudioStream,
  type FishSynthResult,
  type FishSynthStreamResult,
} from './fish-client.ts';
import {
  FfplayPlayer,
  resolveFfplayPath,
  type AudioPlayer,
  type PreparedStreamPlayer,
} from './player.ts';
import { redactKey } from './secret-store.ts';
import { cleanSpeechText } from './stream-parser.ts';

export interface SpeakerStatus {
  state: 'idle' | 'speaking' | 'error';
  queueDepth: number;
  lastError: string | null;
  lastFirstByteMs: number | null;
  lastElapsedMs: number | null;
  ffplayPath: string | null;
  activePresetId: string;
  speed: number;
}

export interface StreamSpeakerOptions {
  getConfig: () => FishVoiceConfigSection;
  getApiKey: () => string | null;
  getEffectiveSpeed: () => number;
  /** 当前全局语速覆盖（fish_voice_switch 临时调速）；null 表示没设过，每句跟随自己的预设。 */
  getSpeedOverride?: () => number | null;
  player?: AudioPlayer;
  synthImpl?: typeof synthesizeFishAudio;
  synthStreamImpl?: typeof synthesizeFishAudioStream;
  prewarmImpl?: typeof prewarmFishConnection | null;
  prewarmCooldownMs?: number;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

/** 单个合成句的可选覆盖项，用于情绪标签与按情绪临时切声线。 */
export interface EnqueueOptions {
  /** 可选：Fish Audio 内联情绪标签，如 "[excited]" */
  emotionTag?: string | null;
  /** 可选：本句临时覆盖的音色预设 id（不修改全局 activePresetId） */
  presetOverrideId?: string | null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/**
 * 混合真流式 + 预取双流水线播放器：
 * 1. 空闲首句使用 `synthesizeFishAudioStream` + `player.playStream`，收到首个音频帧立刻出声；
 * 2. 后续排队句在上一句 HTTP 流收完后立刻用 `synthesizeFishAudio` 预取进内存，实现句间零等待衔接；
 * 3. 打断 / 静音时递增 `generation` 并中止 `AbortController` + 强杀播放器。
 */
export class StreamSpeaker {
  private readonly opts: StreamSpeakerOptions;
  private readonly player: AudioPlayer;
  private readonly synthImpl: typeof synthesizeFishAudio;
  private readonly synthStreamImpl: typeof synthesizeFishAudioStream | null;
  private readonly prewarmImpl: typeof prewarmFishConnection | null;
  private readonly prewarmCooldownMs: number;
  private generation = 0;
  private abortCtrl = new AbortController();
  private synthChain: Promise<void> = Promise.resolve();
  private playChain: Promise<void> = Promise.resolve();
  private pendingCount = 0;
  private state: 'idle' | 'speaking' | 'error' = 'idle';
  private lastError: string | null = null;
  private lastFirstByteMs: number | null = null;
  private lastElapsedMs: number | null = null;
  private lastPrewarmAt = 0;
  private prewarmInFlight: Promise<boolean> | null = null;
  private readonly pendingStartResolvers = new Set<() => void>();

  constructor(opts: StreamSpeakerOptions) {
    this.opts = opts;
    this.player = opts.player ?? new FfplayPlayer(() => opts.getConfig().ffmpegDir);
    this.synthImpl = opts.synthImpl ?? synthesizeFishAudio;
    // 若单测仅注入了 synthImpl 而未显式传入 synthStreamImpl，保持走 buffered 路径以兼容现有单测
    this.synthStreamImpl =
      opts.synthStreamImpl !== undefined
        ? opts.synthStreamImpl
        : opts.synthImpl !== undefined
          ? null
          : synthesizeFishAudioStream;
    this.prewarmImpl =
      opts.prewarmImpl !== undefined
        ? opts.prewarmImpl
        : opts.synthImpl !== undefined || opts.synthStreamImpl !== undefined
          ? null
          : prewarmFishConnection;
    this.prewarmCooldownMs = Math.max(0, opts.prewarmCooldownMs ?? 15_000);
  }

  prewarm(_reason?: string): void {
    if (!this.prewarmImpl) return;
    const cfg = this.opts.getConfig();
    if (!cfg.enabled || !cfg.baseUrl?.trim() || !this.hasKeySilently()) return;

    const now = Date.now();
    if (this.prewarmInFlight || (this.lastPrewarmAt > 0 && now - this.lastPrewarmAt < this.prewarmCooldownMs)) {
      return;
    }

    this.lastPrewarmAt = now;
    this.prewarmInFlight = this.prewarmImpl({
      baseUrl: cfg.baseUrl,
      timeoutMs: Math.min(4000, Math.max(1000, cfg.timeoutMs)),
    })
      .catch(() => false)
      .finally(() => {
        this.prewarmInFlight = null;
      });
  }

  private makeStartSignal(): { promise: Promise<void>; resolve: () => void } {
    let settled = false;
    let resolveFn!: () => void;
    const promise = new Promise<void>((res) => {
      resolveFn = res;
    });
    const resolve = (): void => {
      if (settled) return;
      settled = true;
      this.pendingStartResolvers.delete(resolve);
      resolveFn();
    };
    this.pendingStartResolvers.add(resolve);
    return { promise, resolve };
  }

  hush(reason?: string): void {
    this.generation += 1;
    this.abortCtrl.abort(new Error(reason ?? 'hush'));
    this.abortCtrl = new AbortController();
    this.player.stop();
    this.pendingCount = 0;
    this.state = 'idle';
    for (const resolve of [...this.pendingStartResolvers]) {
      resolve();
    }
    this.pendingStartResolvers.clear();
  }

  enqueue(rawText: string, options?: EnqueueOptions): Promise<void> {
    const text = cleanSpeechText(rawText);
    if (!text) return Promise.resolve();

    const cfg = this.opts.getConfig();
    if (!cfg.enabled) return Promise.resolve();

    const apiKey = this.readKeySafe();
    const preset = options?.presetOverrideId
      ? this.resolveTargetPreset(cfg, options.presetOverrideId)
      : resolveActivePreset(cfg);
    if (!apiKey || !preset) {
      this.state = 'error';
      this.lastError = !apiKey ? 'Fish Audio API Key 未配置' : '未配置可用音色预设';
      return Promise.resolve();
    }

    // 情绪标签置于句首，且只发给合成请求，不进任何审计用的原文
    const emotionTag = options?.emotionTag ? String(options.emotionTag).trim() : '';
    const speakText = emotionTag ? `${emotionTag} ${text}` : text;

    const startSig = this.makeStartSignal();
    const gen = this.generation;
    const signal = this.abortCtrl.signal;
    const speedOverride = this.opts.getSpeedOverride?.() ?? null;
    // 临时音色在全局未调速时连同语速一起跟随目标预设（情绪声线自带快慢）
    const speed =
      options?.presetOverrideId && speedOverride === null
        ? clampSpeed(preset.speed)
        : this.opts.getEffectiveSpeed();
    const volume = clampVolume(preset.volume);
    const pauseMs = Math.max(0, Math.floor(cfg.pauseMs ?? 0));
    const useLiveStream =
      this.pendingCount === 0 &&
      Boolean(this.synthStreamImpl && (this.player.prepareStream || this.player.playStream));

    this.pendingCount += 1;
    this.state = 'speaking';

    const reqBase = {
      baseUrl: cfg.baseUrl,
      apiKey,
      model: cfg.model,
      text: speakText,
      referenceId: preset.referenceId,
      format: cfg.format,
      mp3Bitrate: cfg.mp3Bitrate,
      latency: normalizeLatency(cfg.model, cfg.latency),
      normalize: cfg.normalize,
      speed,
      timeoutMs: cfg.timeoutMs,
      signal,
    };

    if (useLiveStream) {
      const streamReady = makeDeferred<FishSynthStreamResult | null>();
      const streamDone = makeDeferred<void>();
      let prepared: PreparedStreamPlayer | null = null;

      this.synthChain = this.synthChain
        .then(async () => {
          if (gen !== this.generation || signal.aborted) {
            startSig.resolve();
            streamReady.resolve(null);
            streamDone.resolve();
            return;
          }
          this.lastPrewarmAt = Date.now();
          prepared = this.player.prepareStream?.({ format: cfg.format, volume, signal }) ?? null;
          const res = await this.synthStreamImpl!(reqBase);
          if (gen !== this.generation || signal.aborted) {
            prepared?.cancel();
            prepared = null;
            startSig.resolve();
            streamReady.resolve(null);
            streamDone.resolve();
            return;
          }
          this.lastFirstByteMs = res.firstByteMs;
          this.lastError = null;

          const isActive = (): boolean => gen === this.generation && !signal.aborted;
          const setElapsed = (ms: number): void => {
            this.lastElapsedMs = ms;
          };

          const wrappedStream: AsyncIterable<Buffer> = {
            async *[Symbol.asyncIterator]() {
              let notifiedStart = false;
              try {
                for await (const chunk of res.stream) {
                  if (!isActive()) break;
                  yield chunk;
                  if (!notifiedStart && chunk.length > 0) {
                    notifiedStart = true;
                    startSig.resolve();
                  }
                }
              } finally {
                startSig.resolve();
                if (isActive()) {
                  setElapsed(Date.now() - res.startedAt);
                }
                streamDone.resolve();
              }
            },
          };

          streamReady.resolve({
            ...res,
            stream: wrappedStream,
          });
          // 等当前句 HTTP 音频流全部收完后，才允许下一句抢跑合成
          await streamDone.promise;
        })
        .catch((err) => {
          prepared?.cancel();
          prepared = null;
          startSig.resolve();
          if (gen === this.generation && !signal.aborted) {
            const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
            this.state = 'error';
            this.lastError = msg;
            this.opts.log?.('warn', `Fish Audio 流式合成失败: ${msg}`);
          }
          streamReady.resolve(null);
          streamDone.resolve();
        });

      this.playChain = this.playChain
        .then(async () => {
          try {
            const ready = await streamReady.promise;
            if (!ready || gen !== this.generation || signal.aborted) {
              prepared?.cancel();
              prepared = null;
              startSig.resolve();
              return;
            }

            const activePrepared = prepared;
            prepared = null;
            await this.playOneStream(ready.stream, ready.format, volume, signal, apiKey, activePrepared);
            if (gen === this.generation && !signal.aborted && pauseMs > 0) {
              await sleepAbortable(pauseMs, signal);
            }
          } finally {
            prepared?.cancel();
            prepared = null;
            startSig.resolve();
            streamDone.resolve();
            if (gen === this.generation) {
              this.pendingCount = Math.max(0, this.pendingCount - 1);
              if (this.pendingCount === 0 && this.state === 'speaking') {
                this.state = 'idle';
              }
            }
          }
        })
        .catch(() => {
          prepared?.cancel();
          prepared = null;
          startSig.resolve();
          streamDone.resolve();
        });

      return startSig.promise;
    }

    const synthPromise: Promise<FishSynthResult | null> = new Promise((resolve) => {
      this.synthChain = this.synthChain
        .then(async () => {
          if (gen !== this.generation || signal.aborted) {
            startSig.resolve();
            resolve(null);
            return;
          }
          this.lastPrewarmAt = Date.now();
          const result = await this.synthImpl(reqBase);
          if (gen !== this.generation || signal.aborted) {
            startSig.resolve();
            resolve(null);
            return;
          }
          this.lastElapsedMs = result.elapsedMs;
          this.lastError = null;
          resolve(result);
        })
        .catch((err) => {
          startSig.resolve();
          if (gen === this.generation && !signal.aborted) {
            const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
            this.state = 'error';
            this.lastError = msg;
            this.opts.log?.('warn', `Fish Audio 合成失败: ${msg}`);
          }
          resolve(null);
        });
    });

    this.playChain = this.playChain
      .then(async () => {
        try {
          const result = await synthPromise;
          if (!result || gen !== this.generation || signal.aborted) {
            startSig.resolve();
            return;
          }

          startSig.resolve();
          await this.playOne(result.audio, result.format, volume, signal, apiKey);
          if (gen === this.generation && !signal.aborted && pauseMs > 0) {
            await sleepAbortable(pauseMs, signal);
          }
        } finally {
          startSig.resolve();
          if (gen === this.generation) {
            this.pendingCount = Math.max(0, this.pendingCount - 1);
            if (this.pendingCount === 0 && this.state === 'speaking') {
              this.state = 'idle';
            }
          }
        }
      })
      .catch(() => {
        startSig.resolve();
      });

    return startSig.promise;
  }

  async speakTest(
    rawText: string,
    override?: { presetId?: string; speed?: number },
  ): Promise<{ ok: boolean; elapsedMs?: number; firstByteMs?: number; error?: string }> {
    const text = cleanSpeechText(rawText) || '你好呀，我是哈基米。';
    this.hush('speak_test');

    const cfg = this.opts.getConfig();
    const apiKey = this.readKeySafe();
    if (!apiKey) {
      const error = 'Fish Audio API Key 未配置';
      this.state = 'error';
      this.lastError = error;
      return { ok: false, error };
    }

    const preset = this.resolveTargetPreset(cfg, override?.presetId);
    if (!preset) {
      const error = '未找到可用音色预设';
      this.state = 'error';
      this.lastError = error;
      return { ok: false, error };
    }

    const gen = this.generation;
    const signal = this.abortCtrl.signal;
    const speed =
      typeof override?.speed === 'number' && Number.isFinite(override.speed)
        ? clampSpeed(override.speed)
        : clampSpeed(preset.speed);
    const volume = clampVolume(preset.volume);

    this.state = 'speaking';
    this.pendingCount = 1;

    try {
      const req = {
        baseUrl: cfg.baseUrl,
        apiKey,
        model: cfg.model,
        text,
        referenceId: preset.referenceId,
        format: cfg.format,
        mp3Bitrate: cfg.mp3Bitrate,
        latency: normalizeLatency(cfg.model, cfg.latency),
        normalize: cfg.normalize,
        speed,
        timeoutMs: cfg.timeoutMs,
        signal,
      };

      if (this.synthStreamImpl && (this.player.prepareStream || this.player.playStream)) {
        this.lastPrewarmAt = Date.now();
        const prepared = this.player.prepareStream?.({ format: cfg.format, volume, signal }) ?? null;
        try {
          const res = await this.synthStreamImpl(req);
          if (gen !== this.generation || signal.aborted) {
            prepared?.cancel();
            return { ok: false, error: '试听已取消' };
          }
          this.lastFirstByteMs = res.firstByteMs;
          await this.playOneStream(res.stream, res.format, volume, signal, apiKey, prepared);
          const elapsedMs = Date.now() - res.startedAt;
          if (gen === this.generation) {
            this.lastElapsedMs = elapsedMs;
            this.lastError = null;
            this.state = 'idle';
            this.pendingCount = 0;
          }
          return { ok: true, firstByteMs: res.firstByteMs, elapsedMs };
        } catch (err) {
          prepared?.cancel();
          throw err;
        }
      }

      this.lastPrewarmAt = Date.now();
      const res = await this.synthImpl(req);
      if (gen !== this.generation || signal.aborted) {
        return { ok: false, error: '试听已取消' };
      }

      this.lastElapsedMs = res.elapsedMs;
      await this.playOne(res.audio, res.format, volume, signal, apiKey);

      if (gen === this.generation) {
        this.lastError = null;
        this.state = 'idle';
        this.pendingCount = 0;
      }
      return { ok: true, elapsedMs: res.elapsedMs };
    } catch (err) {
      const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
      if (gen === this.generation) {
        this.state = 'error';
        this.lastError = msg;
        this.pendingCount = 0;
      }
      return { ok: false, error: msg };
    }
  }

  getStatus(): SpeakerStatus {
    const cfg = this.opts.getConfig();
    const active = resolveActivePreset(cfg);
    return {
      state: this.state,
      queueDepth: this.pendingCount,
      lastError: this.lastError,
      lastFirstByteMs: this.lastFirstByteMs,
      lastElapsedMs: this.lastElapsedMs,
      ffplayPath: resolveFfplayPath(cfg.ffmpegDir),
      activePresetId: active?.id ?? '',
      speed: this.opts.getEffectiveSpeed(),
    };
  }

  private async playOne(
    audio: Buffer,
    format: FishAudioFormat,
    volume: number,
    signal: AbortSignal,
    apiKey: string,
  ): Promise<void> {
    try {
      await this.player.play(audio, { format, volume, signal });
    } catch (err) {
      if (!signal.aborted) {
        const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
        this.state = 'error';
        this.lastError = msg;
        this.opts.log?.('warn', `播放失败: ${msg}`);
        throw new Error(msg);
      }
    }
  }

  private async playOneStream(
    stream: AsyncIterable<Buffer>,
    format: FishAudioFormat,
    volume: number,
    signal: AbortSignal,
    apiKey: string,
    prepared?: PreparedStreamPlayer | null,
  ): Promise<void> {
    try {
      if (prepared) {
        await prepared.feed(stream);
      } else {
        await this.player.playStream!(stream, { format, volume, signal });
      }
    } catch (err) {
      if (!signal.aborted) {
        const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
        this.state = 'error';
        this.lastError = msg;
        this.opts.log?.('warn', `流式播放失败: ${msg}`);
        throw new Error(msg);
      }
    }
  }

  private hasKeySilently(): boolean {
    try {
      const key = this.opts.getApiKey();
      return Boolean(key && key.trim());
    } catch {
      return false;
    }
  }

  private readKeySafe(): string | null {
    try {
      const key = this.opts.getApiKey();
      return key && key.trim() ? key.trim() : null;
    } catch (err) {
      this.state = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private resolveTargetPreset(cfg: FishVoiceConfigSection, presetId?: string): FishVoicePreset | null {
    if (presetId) {
      const found = cfg.presets.find((p) => p.id === presetId && String(p.referenceId ?? '').trim() !== '');
      if (found) return found;
    }
    return resolveActivePreset(cfg);
  }
}
