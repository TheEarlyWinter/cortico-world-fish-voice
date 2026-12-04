/** 包入口：默认导出 `WorldDefinition`，加载器按 `cortico.kind === 'world'` 识别。 */
import { FISH_VOICE } from './definition.ts';

export default FISH_VOICE;
export { FISH_VOICE };
export {
  FISH_VOICE_ID,
  FISH_VOICE_DEFAULTS,
  DEFAULT_PRESETS,
  normalizeEmotionTriggers,
  normalizeLatency,
  normalizeMp3Bitrate,
  clampSpeed,
  clampVolume,
  resolveActivePreset,
  configGroups,
  type FishAudioFormat,
  type FishAudioLatency,
  type FishMp3Bitrate,
  type FishVoicePreset,
  type FishVoiceConfigSection,
} from './config.ts';
export { FishKeyStore, MASTER_ENV, maskKey, redactKey } from './secret-store.ts';
export {
  FishVoiceWorld,
  STATE_EVENT,
  MODE_EVENT,
  normalizeForDriftCheck,
  type FishPanelState,
  type FishVoiceWorldOptions,
} from './world.ts';
export { FISH_VOICE_TOOL_DECLS } from './tools.ts';
export {
  STAGE_TO_FISH_EMOTION,
  parseStageMarkerTokens,
  resolveFishEmotionTag,
  matchPresetByStageTokens,
} from './emotion.ts';
export {
  JsonStringFieldExtractor,
  SentenceChunker,
  cleanSpeechText,
  type SentenceChunkerOptions,
  type TaggedSpeechChunk,
} from './stream-parser.ts';
export {
  prewarmFishConnection,
  synthesizeFishAudio,
  synthesizeFishAudioStream,
  fishTtsUrl,
  validateAudioBuffer,
  type FishPrewarmOptions,
  type FishSynthRequest,
  type FishSynthResult,
  type FishSynthStreamResult,
} from './fish-client.ts';
export {
  FfplayPlayer,
  resolveFfplayPath,
  buildFfplayArgs,
  type AudioPlayer,
  type PreparedStreamPlayer,
} from './player.ts';
export {
  StreamSpeaker,
  type EnqueueOptions,
  type SpeakerStatus,
  type StreamSpeakerOptions,
} from './speaker.ts';
