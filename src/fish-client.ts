import {
  clampSpeed,
  normalizeLatency,
  normalizeMp3Bitrate,
  type FishAudioFormat,
  type FishAudioLatency,
  type FishMp3Bitrate,
} from './config.ts';
import { redactKey } from './secret-store.ts';

export interface FishSynthRequest {
  baseUrl: string;
  apiKey: string;
  model: string;
  text: string;
  referenceId: string;
  format: FishAudioFormat;
  mp3Bitrate: FishMp3Bitrate;
  latency: FishAudioLatency;
  normalize: boolean;
  speed: number;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface FishSynthResult {
  audio: Buffer;
  format: FishAudioFormat;
  elapsedMs: number;
}

export interface FishSynthStreamResult {
  stream: AsyncIterable<Buffer>;
  format: FishAudioFormat;
  firstByteMs: number;
  startedAt: number;
}

export interface FishPrewarmOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function fishTtsUrl(baseUrl: string): string {
  const clean = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!clean) {
    throw new Error('Fish Audio API 地址未配置');
  }
  return /\/tts$/i.test(clean) ? clean : `${clean}/tts`;
}

export function validateAudioBuffer(buf: Buffer, format: FishAudioFormat): boolean {
  if (format === 'wav') {
    return (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WAVE'
    );
  }
  if (buf.length < 4) return false;
  if (buf.subarray(0, 3).toString('ascii') === 'ID3') return true;
  return buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0;
}

function isRetryableStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

function combineSignals(timeoutMs: number, external?: AbortSignal): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new Error(`Fish Audio 请求超时 (${timeoutMs}ms)`));
  }, Math.max(1000, timeoutMs));

  const onAbort = (): void => {
    ctrl.abort(external?.reason ?? new Error('aborted'));
  };
  if (external) {
    if (external.aborted) {
      ctrl.abort(external.reason ?? new Error('aborted'));
    } else {
      external.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    signal: ctrl.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    },
  };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readErrorDetail(res: Response, apiKey: string): Promise<string> {
  const raw = (await res.text().catch(() => '')).slice(0, 300);
  let detail = raw;
  try {
    const j = JSON.parse(raw) as { message?: unknown; detail?: unknown; error?: { message?: unknown } | string };
    const candidate =
      typeof j.error === 'string'
        ? j.error
        : j.error?.message ?? j.message ?? j.detail;
    if (typeof candidate === 'string' && candidate.trim()) detail = candidate;
  } catch {
    /* non-JSON response body */
  }
  return redactKey(detail.trim() || res.statusText || 'unknown error', apiKey);
}

function buildRequestInit(req: FishSynthRequest): {
  url: string;
  apiKey: string;
  headers: Record<string, string>;
  body: string;
  fetchFn: typeof fetch;
} {
  const apiKey = req.apiKey.trim();
  if (!apiKey) throw new Error('Fish Audio API Key 未配置');
  const referenceId = req.referenceId.trim();
  if (!referenceId) throw new Error('当前音色预设缺少 reference_id');

  const url = fishTtsUrl(req.baseUrl);
  const model = req.model.trim() || 's3-pro-free';
  const latency = normalizeLatency(model, req.latency);
  const fetchFn = req.fetchImpl ?? fetch;

  const payload: Record<string, unknown> = {
    text: req.text,
    reference_id: referenceId,
    format: req.format,
    latency,
    normalize: Boolean(req.normalize),
    prosody: {
      speed: clampSpeed(req.speed),
      volume: 0,
    },
  };
  if (req.format === 'mp3') {
    payload.mp3_bitrate = normalizeMp3Bitrate(req.mp3Bitrate);
  }

  return {
    url,
    apiKey,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      model,
    },
    body: JSON.stringify(payload),
    fetchFn,
  };
}

function wrapAttemptError(
  err: unknown,
  req: FishSynthRequest,
  apiKey: string,
  didTimeout: () => boolean,
): { wrapped: Error; retryable: boolean } {
  const message = redactKey(err instanceof Error ? err.message : String(err), apiKey);
  const wrapped = new Error(didTimeout() ? `Fish Audio 请求超时 (${req.timeoutMs}ms)` : message);
  const nonRetryable = /Fish Audio HTTP (400|401|402|403|404|422|429)|无效的 (MP3|WAV) 音频/.test(
    wrapped.message,
  );
  return { wrapped, retryable: !nonRetryable };
}

/**
 * 调用 Fish Audio `/v1/tts` 并等待整句合成完毕返回 Buffer（用于预取第 2+ 句）。
 */
export async function synthesizeFishAudio(req: FishSynthRequest): Promise<FishSynthResult> {
  const { url, apiKey, headers, body, fetchFn } = buildRequestInit(req);
  const started = Date.now();
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (req.signal?.aborted) {
      throw new Error('Fish Audio 合成已取消');
    }

    const { signal, didTimeout, cleanup } = combineSignals(req.timeoutMs, req.signal);
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal,
      });

      if (!res.ok) {
        const detail = await readErrorDetail(res, apiKey);
        const err = new Error(`Fish Audio HTTP ${res.status}: ${detail}`);
        if (attempt === 0 && isRetryableStatus(res.status) && !req.signal?.aborted) {
          lastError = err;
          await abortableSleep(250, req.signal);
          continue;
        }
        throw err;
      }

      const audio = Buffer.from(await res.arrayBuffer());
      if (!validateAudioBuffer(audio, req.format)) {
        throw new Error(`Fish Audio 返回了无效的 ${req.format.toUpperCase()} 音频数据（${audio.length} bytes）`);
      }

      return {
        audio,
        format: req.format,
        elapsedMs: Date.now() - started,
      };
    } catch (err) {
      if (req.signal?.aborted) {
        throw new Error('Fish Audio 合成已取消');
      }
      const { wrapped, retryable } = wrapAttemptError(err, req, apiKey, didTimeout);
      if (attempt === 0 && retryable) {
        lastError = wrapped;
        await abortableSleep(250, req.signal).catch(() => {});
        continue;
      }
      throw wrapped;
    } finally {
      cleanup();
    }
  }

  throw lastError ?? new Error('Fish Audio 合成失败');
}

/**
 * 流式调用 Fish Audio `/v1/tts`：收到并通过音频头校验后立即返回 `AsyncIterable<Buffer>`，
 * 让播放器无需等整句下载完即可边收边播。
 */
export async function synthesizeFishAudioStream(req: FishSynthRequest): Promise<FishSynthStreamResult> {
  const { url, apiKey, headers, body, fetchFn } = buildRequestInit(req);
  const minHeaderBytes = req.format === 'wav' ? 12 : 4;
  const startedAt = Date.now();
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (req.signal?.aborted) {
      throw new Error('Fish Audio 合成已取消');
    }

    const { signal, didTimeout, cleanup } = combineSignals(req.timeoutMs, req.signal);
    let handoffToStream = false;

    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers,
        body,
        signal,
      });

      if (!res.ok) {
        const detail = await readErrorDetail(res, apiKey);
        const err = new Error(`Fish Audio HTTP ${res.status}: ${detail}`);
        if (attempt === 0 && isRetryableStatus(res.status) && !req.signal?.aborted) {
          lastError = err;
          await abortableSleep(250, req.signal);
          continue;
        }
        throw err;
      }

      if (!res.body) {
        const audio = Buffer.from(await res.arrayBuffer());
        if (!validateAudioBuffer(audio, req.format)) {
          throw new Error(`Fish Audio 返回了无效的 ${req.format.toUpperCase()} 音频数据（${audio.length} bytes）`);
        }
        const firstByteMs = Date.now() - startedAt;
        cleanup();
        handoffToStream = true;
        return {
          format: req.format,
          firstByteMs,
          startedAt,
          stream: {
            async *[Symbol.asyncIterator]() {
              yield audio;
            },
          },
        };
      }

      const reader = res.body.getReader();
      const headChunks: Buffer[] = [];
      let headLen = 0;

      while (headLen < minHeaderBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          const buf = Buffer.from(value);
          headChunks.push(buf);
          headLen += buf.length;
        }
      }

      const initialBuf = headChunks.length === 1 ? headChunks[0]! : Buffer.concat(headChunks);
      if (!validateAudioBuffer(initialBuf, req.format)) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Fish Audio 返回了无效的 ${req.format.toUpperCase()} 音频数据（${initialBuf.length} bytes）`,
        );
      }

      const firstByteMs = Date.now() - startedAt;
      handoffToStream = true;

      const stream: AsyncIterable<Buffer> = {
        async *[Symbol.asyncIterator]() {
          try {
            if (initialBuf.length > 0) {
              yield initialBuf;
            }
            while (!signal.aborted) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                yield Buffer.from(value);
              }
            }
          } catch (err) {
            if (req.signal?.aborted) {
              throw new Error('Fish Audio 合成已取消');
            }
            const msg = redactKey(err instanceof Error ? err.message : String(err), apiKey);
            throw new Error(didTimeout() ? `Fish Audio 请求超时 (${req.timeoutMs}ms)` : msg);
          } finally {
            await reader.cancel().catch(() => {});
            try {
              reader.releaseLock();
            } catch {
              /* ignore */
            }
            cleanup();
          }
        },
      };

      return {
        stream,
        format: req.format,
        firstByteMs,
        startedAt,
      };
    } catch (err) {
      if (req.signal?.aborted) {
        throw new Error('Fish Audio 合成已取消');
      }
      const { wrapped, retryable } = wrapAttemptError(err, req, apiKey, didTimeout);
      if (attempt === 0 && retryable) {
        lastError = wrapped;
        await abortableSleep(250, req.signal).catch(() => {});
        continue;
      }
      throw wrapped;
    } finally {
      if (!handoffToStream) {
        cleanup();
      }
    }
  }

  throw lastError ?? new Error('Fish Audio 合成失败');
}

/**
 * 发送轻量 `HEAD` 请求预热到 Fish Audio API 的 TCP+TLS 连接池，消除首句冷握手耗时。
 * 只要完成 TLS 握手并收到任意 HTTP 状态码（含 405/401）即视为预热成功；任何异常均静默吞掉并返回 false。
 */
export async function prewarmFishConnection(opts: FishPrewarmOptions): Promise<boolean> {
  let url: string;
  try {
    url = fishTtsUrl(opts.baseUrl);
  } catch {
    return false;
  }

  const { signal, cleanup } = combineSignals(opts.timeoutMs ?? 4000);
  const fetchFn = opts.fetchImpl ?? fetch;

  try {
    const res = await fetchFn(url, {
      method: 'HEAD',
      signal,
    });
    await res.body?.cancel().catch(() => {});
    return true;
  } catch {
    return false;
  } finally {
    cleanup();
  }
}
