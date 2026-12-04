import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const MASTER_ENV = 'CORTICO_SECRET_KEY';

const MAGIC = Buffer.from('FV01');
const AAD = Buffer.from('cortico-world-fish-voice-v1');
const KEY_FILE = 'api-key.bin';
const MASTER_FALLBACK_FILE = 'master.key';

/** 只保留前后各 4 位字符；不足 12 位全遮掩。 */
export function maskKey(key: string): string {
  const s = key.trim();
  if (!s) return '';
  if (s.length < 12) return '********';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/** 抹除文本中的已知密钥和 sk-fish-* 明文。 */
export function redactKey(text: string, key?: string | null): string {
  let out = String(text ?? '');
  const cleanKey = String(key ?? '').trim();
  if (cleanKey) {
    out = out.split(cleanKey).join('[redacted]');
  }
  out = out.replace(/sk-fish-[A-Za-z0-9_-]+/g, '[redacted]');
  return out;
}

function decodeMaster(raw: string): Buffer | null {
  const s = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
  if (!s) return null;
  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
  try {
    const buf = Buffer.from(s, 'base64');
    if (buf.length === 32) return buf;
  } catch {
    /* ignore */
  }
  return null;
}

export interface FishKeyStoreOptions {
  dataDir: string;
  secret?: (name: string) => string;
  storeSecret?: (name: string, value: string) => void;
  log?: (message: string) => void;
}

/** AES-256-GCM 加密存储 Fish Audio API Key，绝不把明文写进 config.json。 */
export class FishKeyStore {
  private readonly opts: FishKeyStoreOptions;
  private master: Buffer | null = null;

  constructor(opts: FishKeyStoreOptions) {
    this.opts = opts;
  }

  file(): string {
    return join(this.opts.dataDir, 'secrets', KEY_FILE);
  }

  private masterFallbackFile(): string {
    return join(this.opts.dataDir, 'secrets', MASTER_FALLBACK_FILE);
  }

  has(): boolean {
    return existsSync(this.file());
  }

  mask(): string {
    try {
      const key = this.read();
      return key ? maskKey(key) : '';
    } catch {
      return '';
    }
  }

  read(): string | null {
    const file = this.file();
    if (!existsSync(file)) return null;
    const buf = readFileSync(file);
    if (buf.length < MAGIC.length + 12 + 16 + 1 || !buf.subarray(0, 4).equals(MAGIC)) {
      throw new Error('Fish Audio 密钥文件已损坏或格式无效，请在控制面板重新保存。');
    }
    const nonce = buf.subarray(4, 16);
    const tag = buf.subarray(16, 32);
    const ct = buf.subarray(32);
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.masterKey(), nonce);
      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    } catch (err) {
      throw new Error(
        `Fish Audio 密钥解密失败（主密钥可能已变更或文件损坏）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  save(key: string): string {
    const plain = key.trim();
    if (!plain) throw new Error('API Key 不能为空');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.masterKey(), nonce);
    cipher.setAAD(AAD);
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    const file = this.file();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, Buffer.concat([MAGIC, nonce, tag, ct]), { mode: 0o600 });
    renameSync(tmp, file);
    return maskKey(plain);
  }

  clear(): void {
    const file = this.file();
    if (existsSync(file)) unlinkSync(file);
  }

  private masterKey(): Buffer {
    if (this.master) return this.master;

    const fromHost = this.opts.secret ? decodeMaster(this.opts.secret(MASTER_ENV)) : null;
    if (fromHost) {
      this.master = fromHost;
      return fromHost;
    }

    const fallbackFile = this.masterFallbackFile();
    if (existsSync(fallbackFile)) {
      const fromFile = decodeMaster(readFileSync(fallbackFile, 'utf8'));
      if (fromFile) {
        this.master = fromFile;
        return fromFile;
      }
    }

    const generated = randomBytes(32);
    const b64 = generated.toString('base64');
    if (this.opts.storeSecret) {
      try {
        this.opts.storeSecret(MASTER_ENV, b64);
        this.master = generated;
        return generated;
      } catch (err) {
        this.opts.log?.(`写入宿主 ${MASTER_ENV} 失败，降级使用本地 master.key：${String(err)}`);
      }
    }

    mkdirSync(dirname(fallbackFile), { recursive: true });
    const tmp = `${fallbackFile}.tmp`;
    writeFileSync(tmp, `${b64}\n`, { mode: 0o600 });
    renameSync(tmp, fallbackFile);
    this.master = generated;
    return generated;
  }
}
