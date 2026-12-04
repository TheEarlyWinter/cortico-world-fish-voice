import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { Language } from 'cortico/core/language.ts';
import type { WorldSection } from 'cortico/world.ts';

export const FISH_VOICE_ID = 'fish-voice';

export type FishAudioFormat = 'mp3' | 'wav';
export type FishAudioLatency = 'normal' | 'balanced';
export type FishMp3Bitrate = 64 | 128 | 192;

export interface FishVoicePreset {
  id: string;
  name: string;
  referenceId: string;
  speed: number;
  volume: number;
  description: string;
  /** 触发自动切到该音色的桌宠表情/动作词列表（大小写不敏感，如 ["angry", "pout", "生气", "哈气"]） */
  emotionTriggers?: string[];
}

export interface FishVoiceConfigSection extends WorldSection {
  enabled: boolean;
  baseUrl: string;
  model: string;
  latency: FishAudioLatency;
  format: FishAudioFormat;
  mp3Bitrate: FishMp3Bitrate;
  normalize: boolean;
  activePresetId: string;
  presets: FishVoicePreset[];
  chunkMinChars: number;
  chunkMaxChars: number;
  pauseMs: number;
  speakAsk: boolean;
  syncBubble: boolean;
  /** 把桌宠 【表情】 / <动作> 转成 Fish Audio 内联 [emotion] 标签。 */
  enableEmotionTags: boolean;
  /** 台词标记命中某预设触发词时，本句临时改用该预设合成，不改写 activePresetId。 */
  enableEmotionPresetSwitch: boolean;
  ffmpegDir: string;
  timeoutMs: number;
  keyMask: string;
}

export const DEFAULT_PRESETS: readonly FishVoicePreset[] = [
  {
    id: 'yinshui',
    name: '尹水（默认）',
    referenceId: '593e597927504ca286bad8838db3f63c',
    speed: 1.0,
    volume: 1.0,
    description: '默认日常聊天音色',
  },
];

export const FISH_VOICE_DEFAULTS: FishVoiceConfigSection = {
  enabled: false,
  baseUrl: 'https://api.fish.audio/v1',
  model: 's3-pro-free',
  latency: 'balanced',
  format: 'mp3',
  mp3Bitrate: 64,
  normalize: true,
  activePresetId: 'yinshui',
  presets: DEFAULT_PRESETS.map((p) => ({ ...p })),
  chunkMinChars: 6,
  chunkMaxChars: 45,
  pauseMs: 60,
  speakAsk: true,
  syncBubble: false,
  enableEmotionTags: true,
  enableEmotionPresetSwitch: true,
  ffmpegDir: '',
  timeoutMs: 30000,
  keyMask: '',
};

/** 限制延迟模式：`s3-pro-free` 等不支持 `low`，统一降级保护为 `balanced`。 */
export function normalizeLatency(_model: string, latency: string): FishAudioLatency {
  const clean = String(latency ?? '').trim().toLowerCase();
  if (clean === 'normal') return 'normal';
  return 'balanced';
}

/** 规范化 MP3 码率，仅允许 64 / 128 / 192 kbps；默认回退为极速 64 kbps。 */
export function normalizeMp3Bitrate(v: unknown): FishMp3Bitrate {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 96) return 64;
  if (n <= 160) return 128;
  return 192;
}

/** 将语速钳制在 [0.5, 2.0]，非法值回退为 1.0。 */
export function clampSpeed(v: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.min(2.0, Math.max(0.5, Math.round(v * 100) / 100));
}

/** 将音量倍率钳制在 [0.0, 2.0]，非法值回退为 1.0。 */
export function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.min(2.0, Math.max(0.0, Math.round(v * 100) / 100));
}

/**
 * 规范化触发词列表：接受数组或逗号/空白分隔的字符串，转小写、去空白、去空项并去重。
 * WebUI 表单与配置文件都经过这里，保证比较时只需字面小写匹配。
 */
export function normalizeEmotionTriggers(v: unknown): string[] {
  const raw: unknown[] = Array.isArray(v)
    ? v
    : typeof v === 'string'
      ? v.split(/[,，、/\s]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const token = String(item ?? '').trim().toLowerCase();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** 解析当前激活的音色预设；若 activePresetId 缺失则回退到首个带有效 referenceId 的预设。 */
export function resolveActivePreset(cfg: FishVoiceConfigSection): FishVoicePreset | null {
  const list = Array.isArray(cfg.presets) ? cfg.presets : [];
  const activeId = String(cfg.activePresetId ?? '').trim();
  if (activeId) {
    const exact = list.find((p) => p.id === activeId && String(p.referenceId ?? '').trim() !== '');
    if (exact) return exact;
  }
  return list.find((p) => String(p.referenceId ?? '').trim() !== '') ?? null;
}

const at = (key: string): string => `worlds.${FISH_VOICE_ID}.${key}`;

/** 生成 Cortico WebUI 表单的配置组声明。 */
export function configGroups(language: Language = 'zh'): ConfigGroup[] {
  const en = language === 'en';
  return [
    {
      id: `world:${FISH_VOICE_ID}.service`,
      owner: `world:${FISH_VOICE_ID}`,
      schema: {
        type: 'object',
        title: en ? 'Fish Audio Service' : 'Fish Audio 服务',
        properties: {
          [at('enabled')]: {
            type: 'boolean',
            title: en ? 'Enable Fish Voice' : '启用 Fish Audio 极速语音',
            description: en ? 'Stream pet_say bubbles directly to Fish Audio TTS.' : '订阅桌宠说话输出流并抢跑合成播放。',
            'x-hot': true,
          },
          [at('baseUrl')]: {
            type: 'string',
            title: en ? 'API Base URL' : 'API 地址',
            description: en ? 'Fish Audio API root URL, default https://api.fish.audio/v1.' : 'Fish Audio 接口地址，默认 https://api.fish.audio/v1。',
            'x-hot': true,
          },
          [at('model')]: {
            type: 'string',
            title: en ? 'Model' : '模型',
            description: en ? 'Sent in HTTP header model (default s3-pro-free).' : '通过请求头 model 发送，默认 s3-pro-free（免费档）。',
            'x-hot': true,
          },
          [at('latency')]: {
            type: 'string',
            title: en ? 'Latency Mode' : '延迟模式',
            description: en ? 'balanced is recommended; low is automatically guarded to balanced on s3-pro-free.' : '推荐 balanced；s3-pro-free 不支持 low，代码内会自动保护降级。',
            enum: ['balanced', 'normal'],
            'x-hot': true,
          },
          [at('format')]: {
            type: 'string',
            title: en ? 'Audio Format' : '音频格式',
            description: en ? 'mp3 is smaller and faster over the network; wav skips mp3 decoding.' : 'mp3 体积小首包更快，wav 免压缩直出。',
            enum: ['mp3', 'wav'],
            'x-hot': true,
          },
          [at('mp3Bitrate')]: {
            type: 'integer',
            title: en ? 'MP3 Bitrate' : 'MP3 码率',
            description: en ? '64 kbps is fastest for streaming (default); 128 balanced; 192 highest quality.' : '64 kbps 首包最快（默认），128 均衡，192 最高音质（仅 format=mp3 生效）。',
            minimum: 64,
            maximum: 192,
            multipleOf: 64,
            'x-suffix': 'kbps',
            'x-hot': true,
          },
          [at('normalize')]: {
            type: 'boolean',
            title: en ? 'Text Normalization' : '文本规范化',
            description: en ? 'Let Fish Audio normalize numbers and punctuation.' : '自动规整数字与标点读法。',
            'x-hot': true,
          },
          [at('timeoutMs')]: {
            type: 'integer',
            title: en ? 'Request Timeout (ms)' : '请求超时（毫秒）',
            minimum: 3000,
            maximum: 120000,
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `world:${FISH_VOICE_ID}.stream`,
      owner: `world:${FISH_VOICE_ID}`,
      schema: {
        type: 'object',
        title: en ? 'Streaming & Playback' : '流式切块与本机播放',
        properties: {
          [at('syncBubble')]: {
            type: 'boolean',
            title: en ? 'Audio-Bubble Sync Mode' : '音画同步模式',
            description: en
              ? 'When ON, the pet calls fish_speak before pet_say so the bubble pops up right as audio starts (~0.6-0.9s text wait). When OFF, text appears immediately while voice streams behind.'
              : '开启后桌宠先调用 fish_speak 再调 pet_say，等首帧出声瞬间同步弹气泡（文字多等约 0.6–0.9 秒）；关闭后气泡立刻弹出，语音后台抢跑。',
            'x-hot': true,
          },
          [at('enableEmotionTags')]: {
            type: 'boolean',
            title: en ? 'Emotion Tags' : '情绪语气标签',
            description: en
              ? 'Convert the pet 【expression】/<motion> markers into inline Fish Audio [emotion] tags on the matching chunk.'
              : '把桌宠台词里的【表情】/<动作>自动转成 Fish Audio 内联 [emotion] 标签，让语气跟着表情走。',
            'x-hot': true,
          },
          [at('enableEmotionPresetSwitch')]: {
            type: 'boolean',
            title: en ? 'Emotion-Driven Voice' : '按情绪自动切声线',
            description: en
              ? 'Route a chunk to the preset whose emotion triggers match the marker; the active preset stays unchanged.'
              : '当台词标记命中某个预设的触发词时，仅本句临时改用该预配合成，不改变当前日常音色。',
            'x-hot': true,
          },
          [at('chunkMinChars')]: {
            type: 'integer',
            title: en ? 'Min Chunk Chars' : '最小切块字数',
            description: en ? 'Short sentences below this length merge into the next sentence.' : '短于该字数的句子会自动并入下一句，减少碎片请求。',
            minimum: 1,
            maximum: 40,
            'x-hot': true,
          },
          [at('chunkMaxChars')]: {
            type: 'integer',
            title: en ? 'Max Chunk Chars' : '最大切块字数',
            description: en ? 'Long clauses above this length split at commas.' : '超过该字数会在逗号等停顿处提前切分抢跑。',
            minimum: 12,
            maximum: 200,
            'x-hot': true,
          },
          [at('pauseMs')]: {
            type: 'integer',
            title: en ? 'Inter-chunk Pause (ms)' : '句间停顿（毫秒）',
            minimum: 0,
            maximum: 1000,
            'x-hot': true,
          },
          [at('speakAsk')]: {
            type: 'boolean',
            title: en ? 'Speak pet_ask Bubbles' : '朗读提问气泡 (pet_ask)',
            'x-hot': true,
          },
          [at('ffmpegDir')]: {
            type: 'string',
            title: en ? 'ffmpeg Directory' : 'ffmpeg 目录',
            description: en ? 'Optional folder containing ffplay.exe; leave blank to auto-detect.' : '可选：含 ffplay.exe 的目录；留空则自动探测 PATH 与常见路径。',
            'x-path': { kind: 'directory' },
            'x-hot': true,
          },
        },
      },
    },
  ];
}
