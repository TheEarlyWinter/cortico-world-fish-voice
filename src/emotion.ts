/**
 * 桌宠舞台标记 → Fish Audio 情绪标签 / 音色预设 的路由表。
 *
 * 词表覆盖 Coopanion 桌宠形象包常见表情与动作名（含中文同义词）。
 * 纯位移与中性动作映射为空串，表示「认得这个词，但不对应任何情绪」。
 * 情绪标签只取单个主情绪，遵循 Fish Audio「单句不堆叠冲突情绪」的建议。
 */

import type { FishVoicePreset } from './config.ts';

/** 桌宠表情/动作词 → Fish Audio 内联情绪标签（不含方括号）；空串表示不注入标签。 */
export const STAGE_TO_FISH_EMOTION: Readonly<Record<string, string>> = {
  // 欢快 / 期待
  happy: 'happy',
  '开心': 'happy',
  '高兴': 'happy',
  excited: 'excited',
  '期待': 'excited',
  '星星眼': 'excited',
  '激动': 'excited',
  jump: 'excited',
  flap: 'excited',
  dance: 'excited',

  // 得意 / 调皮
  smug: 'chuckling',
  '得意': 'chuckling',
  '嘚瑟': 'chuckling',
  wink: 'chuckling',
  '眨眼': 'chuckling',

  // 喜欢 / 害羞
  love: 'softly',
  '喜欢': 'softly',
  '爱心': 'softly',
  shy: 'shyly',
  '害羞': 'shyly',
  flustered: 'shyly',
  '慌张': 'shyly',
  '窘': 'shyly',

  // 生气 / 傲娇
  angry: 'angry',
  '生气': 'angry',
  '哈气': 'angry',
  pout: 'annoyed',
  '嘟嘴': 'annoyed',
  '哼': 'annoyed',

  // 难过 / 哭泣
  sad: 'sad',
  '难过': 'sad',
  '伤心': 'sad',
  cry: 'crying',
  '大哭': 'crying',
  '哭': 'crying',

  // 犯困 / 轻声 / 叹气
  sleepy: 'whispering',
  '犯困': 'whispering',
  '困': 'whispering',
  sleep: 'whispering',
  '轻声': 'whispering',
  '耳语': 'whispering',
  sigh: 'sighing',
  '叹气': 'sighing',

  // 惊讶 / 害怕 / 担心
  surprised: 'gasp',
  '惊讶': 'gasp',
  '吃惊': 'gasp',
  scared: 'nervous',
  '害怕': 'nervous',
  '吓到': 'nervous',
  shiver: 'nervous',
  '发抖': 'nervous',
  worried: 'worried',
  '担心': 'worried',
  '着急': 'worried',
  dizzy: 'worried',
  '晕': 'worried',

  // 思考 / 认真 / 疑惑
  determined: 'confident',
  '认真': 'confident',
  '坚定': 'confident',
  thinking: 'curious',
  '思考': 'curious',
  confused: 'curious',
  '疑惑': 'curious',

  // 中性或纯位移：认得，但不注入情绪
  neutral: '',
  '平静': '',
  stand: '',
  sit: '',
  walk: '',
  run: '',
  look: '',
  turn: '',
  nod: '',
  shake: '',
  spin: '',
  wave: '',
  bow: '',
  hop: '',
};

/**
 * 拆分一个完整舞台标记为独立词元。
 * 接受带括号（【happy, wave】 / <smug>）或不带括号的裸串，统一转小写。
 */
export function parseStageMarkerTokens(rawMarker: string): string[] {
  let s = String(rawMarker ?? '').trim();
  if (!s) return [];

  const wrapped = (s.startsWith('【') && s.endsWith('】')) || (s.startsWith('<') && s.endsWith('>'));
  s = wrapped ? s.slice(1, -1) : s.replace(/^[【<]/, '').replace(/[】>]$/, '');

  return s
    .split(/[,，、/\s]+/)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length > 0);
}

/**
 * 按出现顺序取第一个能映射到情绪的标记词元，返回形如 `[excited]` 的内联标签。
 * 无命中或只命中中性动作时返回 null，表示本句不加情绪前缀。
 */
export function resolveFishEmotionTag(tokens: readonly string[]): string | null {
  for (const token of tokens) {
    const mapped = STAGE_TO_FISH_EMOTION[String(token ?? '').trim().toLowerCase()];
    if (mapped) return `[${mapped}]`;
  }
  return null;
}

/**
 * 在预设里查找声明了该标记词元的音色（emotionTriggers，大小写不敏感）。
 * 按词元出现顺序找，先命中先返回；referenceId 为空的预设不参与路由。
 */
export function matchPresetByStageTokens(
  tokens: readonly string[],
  presets: readonly FishVoicePreset[],
): FishVoicePreset | null {
  if (!Array.isArray(presets) || presets.length === 0) return null;

  for (const token of tokens) {
    const needle = String(token ?? '').trim().toLowerCase();
    if (!needle) continue;
    for (const preset of presets) {
      if (String(preset.referenceId ?? '').trim() === '') continue;
      const triggers: string[] = Array.isArray(preset.emotionTriggers) ? preset.emotionTriggers : [];
      if (triggers.some((t) => String(t ?? '').trim().toLowerCase() === needle)) {
        return preset;
      }
    }
  }
  return null;
}
