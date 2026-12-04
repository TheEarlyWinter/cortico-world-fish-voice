/**
 * 增量流式文本解析、舞台标记清洗与句级切块。
 */

import { parseStageMarkerTokens } from './emotion.ts';

const HARD_SENTENCE_END = new Set(['。', '！', '？', '；', '\n']);
const ASCII_SENTENCE_END = new Set(['.', '!', '?', ';']);
const SOFT_BREAK_CHARS = new Set(['，', '、', '：', ',', ':', '—', '…', ' ', '\t']);
const PUNCTUATION_ONLY_RE = /^[\s\p{P}\p{S}]+$/u;

function isAsciiWordOrDigit(ch: string | undefined): boolean {
  return ch !== undefined && /^[A-Za-z0-9]$/.test(ch);
}

/**
 * 清洗口播文本：去除【动作】、<表情>、Markdown 格式与 URL 链接。
 */
export function cleanSpeechText(raw: string): string {
  let s = String(raw ?? '');
  // 去掉桌宠舞台/动作标签
  s = s.replace(/【[^】]*】/g, '');
  s = s.replace(/<[^>]*>/g, '');
  // Markdown 链接 [text](url) -> text，裸链接去掉
  s = s.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, '$1');
  s = s.replace(/https?:\/\/\S+/gi, '');
  // Markdown 强调/代码/标题前缀
  s = s.replace(/`([^`]*)`/g, '$1');
  s = s.replace(/(\*\*|__|~~)/g, '');
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, '');
  s = s.replace(/^\s*[-*+]\s+/gm, '');
  // 规范空白
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/[ \t\f\v]+/g, ' ');
  s = s.replace(/\n{2,}/g, '\n');
  return s.trim();
}

function isSpeakable(text: string): boolean {
  const s = text.trim();
  return s.length > 0 && !PUNCTUATION_ONLY_RE.test(s);
}

type JsonPhase =
  | 'root'
  | 'obj-key-or-end'
  | 'after-key'
  | 'expect-value'
  | 'expect-comma-or-end'
  | 'capturing-value'
  | 'skip-string';

/**
 * 从流式到达的 JSON 片段中实时抽取指定顶层字符串字段（如 pet_say 的 script）。
 * 正确处理嵌套对象/数组、跨 chunk 切分的转义符与 UTF-16 代理对。
 */
export class JsonStringFieldExtractor {
  private readonly targetKey: string;
  private depth = 0;
  private phase: JsonPhase = 'root';
  private keyBuf = '';
  private matchedKey = false;
  private inEscape = false;
  private hexNeeded = 0;
  private hexBuf = '';
  private highSurrogate: number | null = null;
  private startedTarget = false;
  private finishedTarget = false;

  constructor(targetKey: string) {
    this.targetKey = targetKey;
  }

  hasStarted(): boolean {
    return this.startedTarget;
  }

  isFinished(): boolean {
    return this.finishedTarget;
  }

  reset(): void {
    this.depth = 0;
    this.phase = 'root';
    this.keyBuf = '';
    this.matchedKey = false;
    this.inEscape = false;
    this.hexNeeded = 0;
    this.hexBuf = '';
    this.highSurrogate = null;
    this.startedTarget = false;
    this.finishedTarget = false;
  }

  push(delta: string): string {
    if (!delta) return '';
    let out = '';

    for (let i = 0; i < delta.length; i += 1) {
      const ch = delta[i]!;

      if (this.phase === 'capturing-value' || this.phase === 'skip-string') {
        const capturing = this.phase === 'capturing-value';

        if (this.hexNeeded > 0) {
          if (/^[0-9a-fA-F]$/.test(ch)) {
            this.hexBuf += ch;
            this.hexNeeded -= 1;
            if (this.hexNeeded === 0) {
              const code = Number.parseInt(this.hexBuf, 16);
              this.hexBuf = '';
              if (capturing) {
                if (this.highSurrogate !== null) {
                  if (code >= 0xdc00 && code <= 0xdfff) {
                    const cp = 0x10000 + ((this.highSurrogate - 0xd800) << 10) + (code - 0xdc00);
                    out += String.fromCodePoint(cp);
                  } else {
                    out += String.fromCharCode(this.highSurrogate) + String.fromCharCode(code);
                  }
                  this.highSurrogate = null;
                } else if (code >= 0xd800 && code <= 0xdbff) {
                  this.highSurrogate = code;
                } else {
                  out += String.fromCharCode(code);
                }
              }
            }
            continue;
          } else {
            // 非法 \u 序列，安全退回
            if (capturing && this.highSurrogate !== null) {
              out += String.fromCharCode(this.highSurrogate);
              this.highSurrogate = null;
            }
            this.hexNeeded = 0;
            this.hexBuf = '';
          }
        }

        if (this.inEscape) {
          this.inEscape = false;
          if (ch === 'u') {
            this.hexNeeded = 4;
            this.hexBuf = '';
            continue;
          }
          if (capturing && this.highSurrogate !== null) {
            out += String.fromCharCode(this.highSurrogate);
            this.highSurrogate = null;
          }
          if (capturing) {
            switch (ch) {
              case '"':
              case '\\':
              case '/':
                out += ch;
                break;
              case 'b':
                out += '\b';
                break;
              case 'f':
                out += '\f';
                break;
              case 'n':
                out += '\n';
                break;
              case 'r':
                out += '\r';
                break;
              case 't':
                out += '\t';
                break;
              default:
                out += ch;
                break;
            }
          }
          continue;
        }

        if (ch === '\\') {
          this.inEscape = true;
          continue;
        }

        if (this.highSurrogate !== null) {
          if (capturing) out += String.fromCharCode(this.highSurrogate);
          this.highSurrogate = null;
        }

        if (ch === '"') {
          if (capturing) {
            this.finishedTarget = true;
            this.matchedKey = false;
            this.phase = 'expect-comma-or-end';
          } else if (this.depth === 1 && this.phase === 'skip-string') {
            // 可能是顶层 key 刚读完，也可能是在 expect-value 里跳过非目标字符串
            if (this.afterKeyPending) {
              this.afterKeyPending = false;
              this.phase = 'expect-comma-or-end';
            } else {
              this.matchedKey = this.keyBuf === this.targetKey;
              this.keyBuf = '';
              this.phase = 'after-key';
            }
          } else {
            this.phase = 'expect-comma-or-end';
          }
          continue;
        }

        if (capturing) {
          out += ch;
        } else if (this.depth === 1 && !this.afterKeyPending) {
          this.keyBuf += ch;
        }
        continue;
      }

      // 非字符串状态
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;

      if (ch === '{' || ch === '[') {
        this.depth += 1;
        this.matchedKey = false;
        this.afterKeyPending = false;
        this.phase = this.depth === 1 && ch === '{' ? 'obj-key-or-end' : 'expect-value';
        continue;
      }

      if (ch === '}' || ch === ']') {
        this.depth = Math.max(0, this.depth - 1);
        this.matchedKey = false;
        this.afterKeyPending = false;
        this.phase = this.depth === 0 ? 'root' : 'expect-comma-or-end';
        continue;
      }

      if (ch === '"') {
        if (this.depth === 1 && this.phase === 'obj-key-or-end') {
          this.keyBuf = '';
          this.afterKeyPending = false;
          this.phase = 'skip-string';
        } else if (this.depth === 1 && this.phase === 'expect-value' && this.matchedKey) {
          this.startedTarget = true;
          this.phase = 'capturing-value';
        } else {
          this.afterKeyPending = this.depth === 1 && this.phase === 'expect-value';
          this.phase = 'skip-string';
        }
        continue;
      }

      if (ch === ':' && this.depth === 1 && this.phase === 'after-key') {
        this.phase = 'expect-value';
        continue;
      }

      if (ch === ',') {
        if (this.depth === 1) {
          this.matchedKey = false;
          this.afterKeyPending = false;
          this.phase = 'obj-key-or-end';
        } else {
          this.phase = 'expect-value';
        }
        continue;
      }

      // 数字、true/false/null 等标量
      if (this.depth === 1 && this.phase === 'expect-value') {
        this.matchedKey = false;
        this.phase = 'expect-comma-or-end';
      }
    }

    return out;
  }

  private afterKeyPending = false;
}

export interface SentenceChunkerOptions {
  minChars: number;
  maxChars: number;
}

/** 一个已切好的合成块：纯净口播文本 + 切出时暂存的舞台词元。 */
export interface TaggedSpeechChunk {
  /** 纯净口播文本（不含【】/<> 与 [emotion]，用于空句判定和日志） */
  cleanText: string;
  /** 捕获到的原始舞台词元列表（小写，用于映射 [emotion] 与匹配音色预设） */
  stageTokens: string[];
}

/** 暂存的舞台词元及其在正文中的出现位置，用于区分“句前标签”和“句尾孤立标签”。 */
interface PendingToken {
  token: string;
  /** 标签出现时，已进入缓冲区的正文字符数（相对 consumedChars）。 */
  at: number;
}

/**
 * 边吐字边过滤【动作】/<表情>并按句切块，兼顾首句抢跑与短句合并。
 * 舞台标签不进入正文字数统计，因此不会因为标签长度而把 1 个字的短句提前切出去。
 */
export class SentenceChunker {
  private readonly minChars: number;
  private readonly maxChars: number;
  private buf = '';
  private stageKind: '【' | '<' | null = null;
  private stageBuf = '';
  /** 当前句切出前遇到的舞台词元，随命中范围的块一并带走。 */
  private pendingTokens: PendingToken[] = [];
  /** 已经从 buf 切走出去的正文长度，用来把词元定位到具体块上。 */
  private consumedChars = 0;

  constructor(opts: SentenceChunkerOptions) {
    this.minChars = Math.max(1, Math.floor(opts.minChars || 6));
    this.maxChars = Math.max(this.minChars + 4, Math.floor(opts.maxChars || 45));
  }

  /** 纯净切块（兼容旧调用）。 */
  push(delta: string): string[] {
    return this.pushTagged(delta).map((chunk) => chunk.cleanText);
  }

  /** 纯净切块（兼容旧调用）。 */
  flush(): string[] {
    return this.flushTagged().map((chunk) => chunk.cleanText);
  }

  /** 带舞台词元的切块；正文与切分位置和 push() 完全一致。 */
  pushTagged(delta: string): TaggedSpeechChunk[] {
    if (!delta) return [];

    for (let i = 0; i < delta.length; i += 1) {
      const ch = delta[i]!;
      if (this.stageKind !== null) {
        this.stageBuf += ch;
        const close = this.stageKind === '【' ? '】' : '>';
        if (ch === close) {
          // 完整舞台标签不进正文，但词元留着做情绪与声线路由，位置锁定在标签出现处
          const at = this.consumedChars + this.buf.length;
          for (const token of parseStageMarkerTokens(this.stageBuf)) {
            this.pendingTokens.push({ token, at });
          }
          this.stageKind = null;
          this.stageBuf = '';
        } else if (this.stageBuf.length > 80 || (this.stageKind === '<' && ch === '\n')) {
          // 超过合理标签长度，大概率不是标签而是普通小于号
          this.buf += this.stageBuf;
          this.stageKind = null;
          this.stageBuf = '';
        }
        continue;
      }

      if (ch === '【' || ch === '<') {
        this.stageKind = ch;
        this.stageBuf = ch;
        continue;
      }

      this.buf += ch;
    }

    return this.drainReady(false);
  }

  /** 收尾切块；正文已念完时孤立在尾部的标签直接丢弃，不产生空包。 */
  flushTagged(): TaggedSpeechChunk[] {
    if (this.stageKind !== null) {
      if (this.stageKind === '<') {
        this.buf += this.stageBuf;
      }
      // 丢弃未闭合的【... 或已并入的 <...
      this.stageKind = null;
      this.stageBuf = '';
    }
    const out = this.drainReady(true);
    const cleaned = cleanSpeechText(this.buf);
    this.buf = '';
    if (isSpeakable(cleaned)) {
      out.push({ cleanText: cleaned, stageTokens: this.takeAllTokens() });
    }
    // 正文已念完，只剩孤立的尾部标签：直接丢弃，绝不向 Fish Audio 发空请求
    this.pendingTokens = [];
    this.consumedChars = 0;
    return out;
  }

  private drainReady(flushing: boolean): TaggedSpeechChunk[] {
    const out: TaggedSpeechChunk[] = [];

    while (this.buf.length > 0) {
      const splitIdx = this.findSplitIndex(flushing);
      if (splitIdx < 0) break;

      const rawPiece = this.buf.slice(0, splitIdx);
      this.buf = this.buf.slice(splitIdx);
      const limit = this.consumedChars + splitIdx;
      const cleaned = cleanSpeechText(rawPiece);
      // 落在这一块范围内的词元无论正文是否可念都要消费掉，否则会泄漏到下一句
      const taken = this.takeTokensBefore(limit);
      this.consumedChars = limit;
      if (isSpeakable(cleaned)) {
        out.push({ cleanText: cleaned, stageTokens: taken });
      }
    }

    return out;
  }

  /** 取走出现在正文位置 limit 之前的词元；恰好等于 limit 的属于下一句。 */
  private takeTokensBefore(limit: number): string[] {
    if (this.pendingTokens.length === 0) return [];
    const taken: string[] = [];
    const rest: PendingToken[] = [];
    for (const item of this.pendingTokens) {
      if (item.at < limit) {
        taken.push(item.token);
      } else {
        rest.push(item);
      }
    }
    this.pendingTokens = rest;
    return taken;
  }

  private takeAllTokens(): string[] {
    const tokens = this.pendingTokens.map((item) => item.token);
    this.pendingTokens = [];
    return tokens;
  }

  private findSplitIndex(flushing: boolean): number {
    let cleanCount = 0;
    let lastHardIdx = -1;
    let lastSoftIdx = -1;

    for (let i = 0; i < this.buf.length; i += 1) {
      const ch = this.buf[i]!;
      if (ch !== ' ' && ch !== '\t' && ch !== '\n') cleanCount += 1;

      const isHard =
        HARD_SENTENCE_END.has(ch) ||
        (ASCII_SENTENCE_END.has(ch) &&
          !(
            ch === '.' &&
            isAsciiWordOrDigit(this.buf[i - 1]) &&
            isAsciiWordOrDigit(this.buf[i + 1])
          ) &&
          (flushing || i + 1 < this.buf.length));

      if (isHard && cleanCount >= this.minChars) {
        return i + 1;
      }
      if (isHard) {
        lastHardIdx = i + 1;
      }

      if (SOFT_BREAK_CHARS.has(ch) && cleanCount >= this.minChars) {
        lastSoftIdx = i + 1;
      }

      if (cleanCount >= this.maxChars) {
        if (lastSoftIdx > 0) return lastSoftIdx;
        if (lastHardIdx > 0) return lastHardIdx;
        return i + 1;
      }
    }

    return -1;
  }
}
