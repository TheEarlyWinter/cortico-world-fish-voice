import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { clampVolume, type FishAudioFormat } from './config.ts';

export interface PreparedStreamPlayer {
  feed(stream: AsyncIterable<Buffer>): Promise<void>;
  cancel(): void;
}

export interface AudioPlayer {
  play(audio: Buffer, opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal }): Promise<void>;
  playStream?(
    stream: AsyncIterable<Buffer>,
    opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal },
  ): Promise<void>;
  prepareStream?(opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal }): PreparedStreamPlayer | null;
  stop(): void;
  isAvailable(): boolean;
}

/**
 * 跨平台兜底搜索路径：先看用户 home 下的常见位置，再看系统级目录。
 * 这里不能写死任何具体用户名——包要在所有机器上都能跑。
 */
export function getFallbackFfplayPaths(): string[] {
  if (process.platform === 'win32') {
    const home = homedir();
    return [
      join(home, 'ffmpeg', 'ffplay.exe'),
      join(home, 'ffmpeg', 'bin', 'ffplay.exe'),
      join(home, 'scoop', 'shims', 'ffplay.exe'),
      'C:\\ffmpeg\\bin\\ffplay.exe',
      'D:\\ffmpeg\\bin\\ffplay.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffplay.exe',
    ];
  }
  return ['/opt/homebrew/bin/ffplay', '/usr/local/bin/ffplay', '/usr/bin/ffplay'];
}

function findInDir(dir: string): string | null {
  const clean = dir.trim();
  if (!clean) return null;
  for (const name of process.platform === 'win32' ? ['ffplay.exe', 'ffplay'] : ['ffplay']) {
    const candidate = join(clean, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 解析本机 `ffplay` 可执行文件路径：配置目录 -> PATH -> 常见路径。 */
export function resolveFfplayPath(configuredDir?: string): string | null {
  if (configuredDir) {
    const hit = findInDir(configuredDir);
    if (hit) return hit;
  }
  const envPath = process.env.PATH ?? '';
  for (const dir of envPath.split(delimiter)) {
    const hit = findInDir(dir);
    if (hit) return hit;
  }
  for (const p of getFallbackFfplayPaths()) {
    if (existsSync(p)) return p;
  }
  return null;
}

/** 构造低延迟 ffplay 管道播放参数，大幅压缩首帧探测缓冲时间。 */
export function buildFfplayArgs(format: FishAudioFormat, volume: number): string[] {
  const vol = clampVolume(volume);
  const args: string[] = [
    '-nodisp',
    '-autoexit',
    '-loglevel',
    'error',
    '-fflags',
    'nobuffer',
    '-flags',
    'low_delay',
    '-probesize',
    format === 'wav' ? '4096' : '8192',
    '-analyzeduration',
    format === 'wav' ? '0' : '50000',
  ];
  if (Math.abs(vol - 1.0) > 0.01) {
    args.push('-af', `volume=${vol}`);
  }
  args.push('-f', format, '-i', 'pipe:0');
  return args;
}

/**
 * 通过 `ffplay` stdin 管道直接播放内存或流式音频字节，不写临时文件，支持立即强杀打断。
 */
export class FfplayPlayer implements AudioPlayer {
  private readonly getConfiguredDir?: () => string | undefined;
  private activeChild: ChildProcess | null = null;
  private stoppedCurrent = false;

  constructor(getConfiguredDir?: () => string | undefined) {
    this.getConfiguredDir = getConfiguredDir;
  }

  resolveExecutable(): string | null {
    return resolveFfplayPath(this.getConfiguredDir?.());
  }

  isAvailable(): boolean {
    return this.resolveExecutable() !== null;
  }

  stop(): void {
    this.stoppedCurrent = true;
    const child = this.activeChild;
    this.activeChild = null;
    if (child && !child.killed) {
      try {
        child.kill();
      } catch {
        /* process may already have exited */
      }
    }
  }

  play(audio: Buffer, opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal }): Promise<void> {
    return this.playStream(
      {
        async *[Symbol.asyncIterator]() {
          yield audio;
        },
      },
      opts,
    );
  }

  prepareStream(opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal }): PreparedStreamPlayer | null {
    if (opts.signal?.aborted) return null;
    const exe = this.resolveExecutable();
    if (!exe) return null;

    this.stop();
    this.stoppedCurrent = false;

    const child = spawn(exe, buildFfplayArgs(opts.format, opts.volume), {
      windowsHide: true,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    this.activeChild = child;

    let stderr = '';
    let childDone = false;
    let settled = false;
    let cancelled = false;
    let resolveExit!: () => void;
    let rejectExit!: (err: Error) => void;
    const exitPromise = new Promise<void>((res, rej) => {
      resolveExit = res;
      rejectExit = rej;
    });
    // 防止在 feed() 调用前因提前启动失败产生 unhandled rejection
    exitPromise.catch(() => {});

    const waiters = new Set<() => void>();
    const wakeWaiters = (): void => {
      for (const fn of waiters) fn();
      waiters.clear();
    };

    const isAborted = (): boolean => cancelled || this.stoppedCurrent || Boolean(opts.signal?.aborted);

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      childDone = true;
      if (this.activeChild === child) {
        this.activeChild = null;
      }
      opts.signal?.removeEventListener('abort', onAbort);
      wakeWaiters();
      if (err) rejectExit(err);
      else resolveExit();
    };

    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      if (!child.killed) {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }
      finish();
    };

    const onAbort = (): void => {
      this.stoppedCurrent = true;
      cancel();
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 512) stderr = stderr.slice(-512);
    });

    child.stdin?.on('error', () => {
      // 提前打断时 EPIPE 属正常现象
    });

    child.on('error', (err) => {
      if (isAborted()) {
        finish();
        return;
      }
      finish(new Error(`ffplay 启动失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (isAborted() || code === 0 || code === null) {
        finish();
        return;
      }
      const detail = stderr.trim() || `退出码 ${code}`;
      finish(new Error(`ffplay 播放失败: ${detail}`));
    });

    const waitDrainOrDone = (): Promise<void> =>
      new Promise((resolve) => {
        const stdin = child.stdin;
        if (childDone || isAborted() || !stdin || stdin.destroyed) {
          resolve();
          return;
        }
        const wake = (): void => {
          stdin.removeListener('drain', wake);
          stdin.removeListener('close', wake);
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
        stdin.once('drain', wake);
        stdin.once('close', wake);
      });

    const feed = async (stream: AsyncIterable<Buffer>): Promise<void> => {
      if (childDone || isAborted()) {
        await exitPromise;
        return;
      }

      try {
        for await (const chunk of stream) {
          if (childDone || isAborted() || !child.stdin || child.stdin.destroyed) {
            break;
          }
          if (chunk.length === 0) continue;
          const ok = child.stdin.write(chunk);
          if (!ok) {
            await waitDrainOrDone();
          }
        }
        if (!childDone && !isAborted() && child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch (err) {
        if (!isAborted()) {
          if (!child.killed) {
            try {
              child.kill();
            } catch {
              /* ignore */
            }
          }
          const streamErr = err instanceof Error ? err : new Error(String(err));
          finish(streamErr);
          await exitPromise.catch(() => {});
          throw streamErr;
        }
      }

      await exitPromise;
    };

    return { feed, cancel };
  }

  async playStream(
    stream: AsyncIterable<Buffer>,
    opts: { format: FishAudioFormat; volume: number; signal?: AbortSignal },
  ): Promise<void> {
    if (opts.signal?.aborted) return;
    const prepared = this.prepareStream(opts);
    if (!prepared) {
      throw new Error('未找到 ffplay，请在配置中设置 ffmpeg 目录或将其加入 PATH');
    }
    return prepared.feed(stream);
  }
}
