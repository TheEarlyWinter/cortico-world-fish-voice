import { join } from 'node:path';
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import { FISH_VOICE_DEFAULTS, FISH_VOICE_ID, type FishVoiceConfigSection } from './config.ts';
import { FishKeyStore } from './secret-store.ts';
import { FISH_VOICE_TOOL_DECLS } from './tools.ts';
import { FishVoiceWorld, MODE_EVENT, STATE_EVENT } from './world.ts';

const DESCRIBE: WorldDescribe = {
  tools: describeTools(FISH_VOICE_TOOL_DECLS, {
    fish_voice_switch: {
      zh: '列出或切换 Fish Audio 音色预设、微调语速，或立即静音。',
      en: 'List or switch Fish Audio voice presets, adjust speed, or silence playback.',
    },
    fish_speak: {
      zh: '仅在「音画同步模式」下于 pet_say 前调用，等首帧语音出声时放行后续气泡。',
      en: 'Called before pet_say in Audio-Bubble Sync Mode so the bubble pops up right as audio begins.',
    },
  }),
  events: [
    {
      type: STATE_EVENT,
      description: {
        zh: 'Fish Audio 语音可用状态或当前预设变化，随下一批事件送达。',
        en: 'Fish Audio voice readiness or active preset changed; delivered with the next batch of events.',
      },
      trigger: 'piggyback',
    },
    {
      type: MODE_EVENT,
      description: {
        zh: '音画同步模式开关状态切换，通知桌宠调整 fish_speak / pet_say 调用顺序。',
        en: 'Audio-bubble sync mode toggled; instructs the pet whether to call fish_speak before pet_say.',
      },
      trigger: 'piggyback',
    },
  ],
};

export const FISH_VOICE: WorldDefinition<FishVoiceConfigSection> = {
  id: FISH_VOICE_ID,
  label: 'Fish Audio 极速语音',
  defaults: () => structuredClone(FISH_VOICE_DEFAULTS),
  create: (ctx) => {
    const dataDir = join(ctx.dataDir, FISH_VOICE_ID);
    const keyStore = new FishKeyStore({
      dataDir,
      secret: (name) => ctx.secret(name),
      storeSecret: (name, value) => ctx.storeSecret(name, value),
    });
    return new FishVoiceWorld({
      cfg: ctx.cfg,
      dataDir,
      keyStore,
      persist: (patch) => ctx.persist(patch),
    });
  },
  describe: DESCRIBE,
};
