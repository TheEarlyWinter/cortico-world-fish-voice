import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  OutputTap,
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import type { DeepPartial } from 'cortico/world.ts';
import {
  clampSpeed,
  clampVolume,
  configGroups,
  FISH_VOICE_ID,
  normalizeEmotionTriggers,
  normalizeLatency,
  resolveActivePreset,
  type FishAudioFormat,
  type FishAudioLatency,
  type FishVoiceConfigSection,
  type FishVoicePreset,
} from './config.ts';
import { matchPresetByStageTokens, resolveFishEmotionTag } from './emotion.ts';
import type {
  prewarmFishConnection,
  synthesizeFishAudio,
  synthesizeFishAudioStream,
} from './fish-client.ts';
import type { AudioPlayer } from './player.ts';
import type { FishKeyStore } from './secret-store.ts';
import { StreamSpeaker, type EnqueueOptions, type SpeakerStatus } from './speaker.ts';
import {
  JsonStringFieldExtractor,
  SentenceChunker,
  cleanSpeechText,
  type TaggedSpeechChunk,
} from './stream-parser.ts';
import { FISH_VOICE_TOOL_DECLS } from './tools.ts';

type StreamEvent = Parameters<OutputTap['onEvent']>[0];

export const STATE_EVENT = 'fish-voice.state';
export const MODE_EVENT = 'fish-voice.mode';
const SYNC_WAIT_MAX_MS = 4000;
const SYNC_BUDGET_TTL_MS = 30_000;
const RECENT_UNPAIRED_TTL_MS = 25_000;
const SPLIT_ROUND_NUDGE_COOLDOWN_MS = 60_000;
const ENV_PROMPT_PATH = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

/** 将文本去除舞台动作标签、空白及标点后提取纯文字，用于比对 fish_speak 与 pet_say 是否改词偏离。 */
export function normalizeForDriftCheck(text: string): string {
  return cleanSpeechText(text).replace(/[，。！？、；：,.!?;:…~—\-·\s"“”'‘’（）()]/g, '');
}

function raceTimeout(promise: Promise<void>, ms: number): Promise<void> {
  if (ms <= 0) return promise;
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    void promise.then(done, done);
  });
}

export interface FishPanelState {
  ready: boolean;
  enabled: boolean;
  keySet: boolean;
  keyMask: string;
  keyError: string | null;
  baseUrl: string;
  model: string;
  format: FishAudioFormat;
  latency: FishAudioLatency;
  syncBubble: boolean;
  enableEmotionTags: boolean;
  enableEmotionPresetSwitch: boolean;
  activePresetId: string;
  presets: FishVoicePreset[];
  speaker: SpeakerStatus;
}

export interface FishVoiceWorldOptions {
  cfg: FishVoiceConfigSection;
  dataDir: string;
  keyStore: FishKeyStore;
  persist: (patch: DeepPartial<FishVoiceConfigSection>) => void;
  player?: AudioPlayer;
  synthImpl?: typeof synthesizeFishAudio;
  synthStreamImpl?: typeof synthesizeFishAudioStream;
  prewarmImpl?: typeof prewarmFishConnection | null;
  prewarmCooldownMs?: number;
  log?: (level: 'info' | 'warn', msg: string) => void;
}

interface SyncSpeakRecord {
  firstAudio: Promise<void>;
  resolveReady: () => void;
  linked: boolean;
}

interface UnpairedFishSpeak {
  roundId: number;
  at: number;
  cleaned: string;
  norm: string;
  chunkNorms: string[];
}

interface TrackedCall {
  id: string;
  toolName: string;
  targetKey: string;
  isFishSpeak: boolean;
  auditOnly: boolean;
  rawAccumulated: string;
  /** 本条调用内生效的情绪声线；新情绪词元出现时被覆盖，无新标签则继续沿用。 */
  currentPresetId: string | null;
  syncRecord?: SyncSpeakRecord;
  unpairedRecord?: UnpairedFishSpeak;
  pairedFishSpeak?: UnpairedFishSpeak;
  extractor: JsonStringFieldExtractor;
  chunker: SentenceChunker;
}

export class FishVoiceWorld implements World {
  readonly id = FISH_VOICE_ID;
  private readonly opts: FishVoiceWorldOptions;
  private host: WorldHost | null = null;
  private runtimeSpeedOverride: number | null = null;
  private readonly speaker: StreamSpeaker;
  private appliedSyncBubble: boolean;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private currentRoundId = 0;
  private lastSplitRoundNudgeAt = 0;
  private readonly pendingSyncSpeaks: SyncSpeakRecord[] = [];
  private readonly roundSpokenByPetSay = new Set<string>();
  private readonly pendingUnpairedFishSpeaks: UnpairedFishSpeak[] = [];
  private readonly recentUnpairedChunkNorms: Array<{ norm: string; at: number }> = [];

  constructor(opts: FishVoiceWorldOptions) {
    this.opts = opts;
    this.appliedSyncBubble = Boolean(opts.cfg.syncBubble);
    this.speaker = new StreamSpeaker({
      getConfig: () => this.opts.cfg,
      getApiKey: () => this.opts.keyStore.read(),
      getEffectiveSpeed: () => this.effectiveSpeed(),
      getSpeedOverride: () => this.runtimeSpeedOverride,
      player: opts.player,
      synthImpl: opts.synthImpl,
      synthStreamImpl: opts.synthStreamImpl,
      prewarmImpl: opts.prewarmImpl,
      prewarmCooldownMs: opts.prewarmCooldownMs,
      log: opts.log,
    });
  }

  private hasUsableKey(): boolean {
    try {
      return Boolean(this.opts.keyStore.read());
    } catch {
      return false;
    }
  }

  private effectiveSpeed(): number {
    if (this.runtimeSpeedOverride !== null) return this.runtimeSpeedOverride;
    return clampSpeed(resolveActivePreset(this.opts.cfg)?.speed ?? 1.0);
  }

  getSpeaker(): StreamSpeaker {
    return this.speaker;
  }

  envPromptVars(): Record<string, string> | null {
    if (!this.opts.cfg.enabled) return null;
    const active = resolveActivePreset(this.opts.cfg);
    const activeText = active
      ? `${active.name} (${active.id}, 语速 ${this.effectiveSpeed()}x)`
      : '未选择音色';
    const presetsText = this.opts.cfg.presets.length
      ? this.opts.cfg.presets
          .map((p) => {
            const triggers =
              Array.isArray(p.emotionTriggers) && p.emotionTriggers.length
                ? ` [触发词: ${p.emotionTriggers.join(', ')}]`
                : '';
            return `${p.id}=${p.name}${p.description ? `(${p.description})` : ''}${triggers}`;
          })
          .join('、')
      : '无';
    const ready = this.hasUsableKey() && active !== null;
    const stateText = ready ? `就绪 (${this.opts.cfg.model})` : '未配置密钥或音色';
    const modeText = this.opts.cfg.syncBubble
      ? '音画同步模式（先调 fish_speak，紧跟 pet_say）'
      : '极速抢跑模式（直接调 pet_say，不要调 fish_speak）';
    return {
      'fishVoice.active': activeText,
      'fishVoice.presets': presetsText,
      'fishVoice.state': stateText,
      'fishVoice.mode': modeText,
    };
  }

  tools(): ToolDef[] {
    const switchDecl = FISH_VOICE_TOOL_DECLS[0]!;
    const speakDecl = FISH_VOICE_TOOL_DECLS[1]!;
    return [
      {
        ...switchDecl,
        handler: (args, ctx) => this.handleSwitch(args, ctx),
      },
      {
        ...speakDecl,
        handler: (args, ctx) => this.handleSpeak(args, ctx),
      },
    ];
  }

  private syncModeChange(): void {
    const next = Boolean(this.opts.cfg.syncBubble);
    if (next === this.appliedSyncBubble) return;
    this.appliedSyncBubble = next;
    if (!this.host) return;
    const text = next
      ? '音画同步模式已开启：接下来每次说话，请在同一次回复里成对连发 fish_speak(text) 和 pet_say(script)，直接把 pet_say 的整段 script 原样一字不差复制进 fish_speak（带【表情】<动作>也行，系统会自动剥离），严禁缩写、改词或只在 pet_say 里加后半句，也不要只调 fish_speak 漏掉 pet_say。'
      : '音画同步模式已关闭（已切回极速模式）：接下来只需正常调用 pet_say 说话，不要再调用 fish_speak。';
    void this.host.pushEvent(
      {
        type: MODE_EVENT,
        ts: new Date().toISOString(),
        source: this.id,
        origin: 'internal',
        senderKey: this.id,
        text,
      },
      { trigger: 'piggyback' },
    );
  }

  private async handleSpeak(args: Record<string, unknown>, _ctx: ToolCallContext): Promise<string | ToolOutcome> {
    this.syncModeChange();
    if (!this.opts.cfg.enabled) {
      return 'Fish Audio 语音当前未启用，直接用 pet_say 显示气泡即可。';
    }
    if (!this.opts.cfg.syncBubble) {
      return '当前未开启音画同步模式，直接用 pet_say 说话即可，无需调用 fish_speak。';
    }

    const rawText = String(args.text ?? '');
    const cleaned = cleanSpeechText(rawText);
    if (!cleaned) {
      return '无可读文本，已跳过语音。';
    }

    if (this.pendingSyncSpeaks.length > 0) {
      const pending = this.pendingSyncSpeaks.shift()!;
      await raceTimeout(pending.firstAudio, SYNC_WAIT_MAX_MS);
      return `已同步开播：「${cleaned}」。（请与 pet_say 在同一轮连发且正文一字不差，勿拆成两轮等回执）`;
    }

    if (this.roundSpokenByPetSay.has(cleaned)) {
      return '本句已朗读，无需重复。';
    }

    const chunker = new SentenceChunker({
      minChars: this.opts.cfg.chunkMinChars,
      maxChars: this.opts.cfg.chunkMaxChars,
    });
    const chunks = [...chunker.pushTagged(rawText), ...chunker.flushTagged()];
    this.pendingUnpairedFishSpeaks.push({
      roundId: this.currentRoundId,
      at: Date.now(),
      cleaned,
      norm: normalizeForDriftCheck(cleaned),
      chunkNorms: chunks.map((c) => normalizeForDriftCheck(c.cleanText)).filter(Boolean),
    });
    const holder: { currentPresetId: string | null } = { currentPresetId: null };
    let firstPromise: Promise<void> | null = null;
    for (const chunk of chunks) {
      if (!chunk.cleanText) continue;
      const p = this.speaker.enqueue(chunk.cleanText, this.routeChunkOptions(holder, chunk));
      if (!firstPromise) {
        firstPromise = p;
      }
    }
    if (firstPromise) {
      await raceTimeout(firstPromise, SYNC_WAIT_MAX_MS);
    }
    return `已同步开播：「${cleaned}」。（请与 pet_say 在同一轮连发且正文一字不差，勿拆成两轮等回执）`;
  }

  /**
   * 为一个已切分的合成块决定情绪标签与临时声线。
   * 新情绪词元出现时重新路由并覆盖本条调用后续分句；没有新标签则沿用当前声线，
   * 但 [emotion] 只在紧跟标签的那一分句注入一次，避免整段都带同一种语气。
   */
  private routeChunkOptions(
    holder: { currentPresetId: string | null },
    chunk: TaggedSpeechChunk,
  ): EnqueueOptions {
    const cfg = this.opts.cfg;
    let emotionTag: string | null = null;

    if (chunk.stageTokens.length > 0) {
      const matched = matchPresetByStageTokens(chunk.stageTokens, cfg.presets);
      holder.currentPresetId = matched?.id ?? null;
      emotionTag = resolveFishEmotionTag(chunk.stageTokens);
    }

    const options: EnqueueOptions = {};
    if (cfg.enableEmotionPresetSwitch && holder.currentPresetId) {
      options.presetOverrideId = holder.currentPresetId;
    }
    if (cfg.enableEmotionTags && emotionTag) {
      options.emotionTag = emotionTag;
    }
    return options;
  }

  private async handleSwitch(args: Record<string, unknown>, _ctx: ToolCallContext): Promise<string | ToolOutcome> {
    const action = String(args.action ?? '').trim();
    const presets = Array.isArray(this.opts.cfg.presets) ? this.opts.cfg.presets : [];

    if (action === 'list') {
      const current = resolveActivePreset(this.opts.cfg);
      if (!presets.length) return '当前没有配置任何音色预设。';
      const lines = presets.map((p) => {
        const mark = current?.id === p.id ? ' [当前]' : '';
        const desc = p.description ? ` — ${p.description}` : '';
        return `- ${p.id}: ${p.name} (speed=${clampSpeed(p.speed)}x)${mark}${desc}`;
      });
      return `可用音色预设：\n${lines.join('\n')}`;
    }

    if (action === 'select') {
      const presetId = String(args.presetId ?? '').trim();
      let target = resolveActivePreset(this.opts.cfg);
      if (presetId) {
        const found = presets.find((p) => p.id === presetId || p.name === presetId);
        if (!found) {
          const validIds = presets.map((p) => p.id).join(', ') || '无';
          return { text: `找不到音色预设 "${presetId}"，可用 id：${validIds}`, failed: true };
        }
        target = found;
        this.opts.cfg.activePresetId = found.id;
        this.opts.persist({ activePresetId: found.id });
      } else if (!target) {
        return { text: '未指定 presetId，且当前没有可用音色预设。', failed: true };
      }

      if (typeof args.speed === 'number' && Number.isFinite(args.speed)) {
        this.runtimeSpeedOverride = clampSpeed(args.speed);
      } else {
        this.runtimeSpeedOverride = null;
      }

      return `已切换至音色「${target.name}」(${target.id})，当前语速 ${this.effectiveSpeed()}x。`;
    }

    if (action === 'hush') {
      this.speaker.hush('tool');
      return '已执行静音。';
    }

    return { text: `不支持的操作 "${action}"，请使用 list / select / hush。`, failed: true };
  }

  outputTap(): OutputTap | undefined {
    if (!this.opts.cfg.enabled) return undefined;

    const tracked = new Map<string, TrackedCall>();
    const indexToId = new Map<number, string>();

    const enqueueChunk = (entry: TrackedCall, chunk: TaggedSpeechChunk): void => {
      if (!chunk.cleanText) return;
      if (entry.isFishSpeak && this.roundSpokenByPetSay.has(chunk.cleanText)) {
        return;
      }
      if (!entry.isFishSpeak && entry.toolName === 'pet_say') {
        this.pruneStaleSyncState();
        const chunkNorm = normalizeForDriftCheck(chunk.cleanText);
        if (chunkNorm) {
          const hitIdx = this.recentUnpairedChunkNorms.findIndex((item) => item.norm === chunkNorm);
          if (hitIdx >= 0) {
            this.recentUnpairedChunkNorms.splice(hitIdx, 1);
            return;
          }
        }
      }
      if (entry.isFishSpeak && entry.unpairedRecord) {
        const chunkNorm = normalizeForDriftCheck(chunk.cleanText);
        if (chunkNorm) {
          entry.unpairedRecord.chunkNorms.push(chunkNorm);
        }
      }
      const p = this.speaker.enqueue(chunk.cleanText, this.routeChunkOptions(entry, chunk));
      if (entry.syncRecord && !entry.syncRecord.linked) {
        entry.syncRecord.linked = true;
        const rec = entry.syncRecord;
        void p.then(
          () => rec.resolveReady(),
          () => rec.resolveReady(),
        );
      }
    };

    const feedDelta = (entry: TrackedCall, delta: string): void => {
      if (!delta) return;
      const textDelta = entry.extractor.push(delta);
      if (!textDelta) return;
      entry.rawAccumulated += textDelta;
      if (entry.auditOnly) return;
      for (const chunk of entry.chunker.pushTagged(textDelta)) {
        enqueueChunk(entry, chunk);
      }
    };

    const finishEntry = (entry: TrackedCall, fullArguments?: string): void => {
      if (entry.auditOnly) {
        if (!entry.extractor.hasStarted() && fullArguments) {
          try {
            const parsed = JSON.parse(fullArguments) as Record<string, unknown>;
            const val = parsed[entry.targetKey];
            if (typeof val === 'string' && val) {
              entry.rawAccumulated += val;
            }
          } catch {
            /* ignore */
          }
        }
        const petCleaned = cleanSpeechText(entry.rawAccumulated);
        const petNorm = normalizeForDriftCheck(petCleaned);
        const spoken = entry.pairedFishSpeak;
        if (spoken && spoken.norm && petNorm && petNorm !== spoken.norm && this.host) {
          void this.host.pushEvent(
            {
              type: MODE_EVENT,
              ts: new Date().toISOString(),
              source: this.id,
              origin: 'internal',
              senderKey: this.id,
              text: `台词偏离纠偏：刚才 fish_speak 念的是「${spoken.cleaned}」，但 pet_say 显示的是「${petCleaned}」，字和声音对不上！下次必须把 pet_say 的整段 script 原封不动一字不差复制进 fish_speak（连【表情】<动作>一起复制就行，系统会自动剥离），绝不许改词、缩写或扩写后半句。`,
            },
            { trigger: 'piggyback' },
          );
        } else if (
          spoken &&
          spoken.roundId !== this.currentRoundId &&
          this.host &&
          Date.now() - this.lastSplitRoundNudgeAt >= SPLIT_ROUND_NUDGE_COOLDOWN_MS
        ) {
          this.lastSplitRoundNudgeAt = Date.now();
          void this.host.pushEvent(
            {
              type: MODE_EVENT,
              ts: new Date().toISOString(),
              source: this.id,
              origin: 'internal',
              senderKey: this.id,
              text: '调用方式提示：刚才你把 fish_speak 和 pet_say 拆成了两轮调用，导致气泡晚了几秒才弹出。下次请在同一轮回复里连续发出 fish_speak 和 pet_say，不要等 fish_speak 回执再发 pet_say。',
            },
            { trigger: 'piggyback' },
          );
        }
        tracked.delete(entry.id);
        return;
      }

      if (!entry.extractor.hasStarted() && fullArguments) {
        try {
          const parsed = JSON.parse(fullArguments) as Record<string, unknown>;
          const val = parsed[entry.targetKey];
          if (typeof val === 'string' && val) {
            entry.rawAccumulated += val;
            for (const chunk of entry.chunker.pushTagged(val)) {
              enqueueChunk(entry, chunk);
            }
          }
        } catch {
          /* 若不是完整 JSON，忽略兜底 */
        }
      }
      for (const chunk of entry.chunker.flushTagged()) {
        enqueueChunk(entry, chunk);
      }
      if (entry.isFishSpeak) {
        if (entry.syncRecord && !entry.syncRecord.linked) {
          entry.syncRecord.linked = true;
          entry.syncRecord.resolveReady();
        }
        const cleaned = cleanSpeechText(entry.rawAccumulated);
        if (cleaned && entry.unpairedRecord) {
          entry.unpairedRecord.cleaned = cleaned;
          entry.unpairedRecord.norm = normalizeForDriftCheck(cleaned);
        }
      }
      if (!entry.isFishSpeak && entry.toolName === 'pet_say') {
        const cleaned = cleanSpeechText(entry.rawAccumulated);
        if (cleaned) {
          this.roundSpokenByPetSay.add(cleaned);
        }
      }
      tracked.delete(entry.id);
    };

    const resetForNewRound = (): void => {
      for (const rec of this.pendingSyncSpeaks.splice(0)) {
        rec.resolveReady();
      }
      this.roundSpokenByPetSay.clear();
      this.pruneStaleSyncState();
    };

    const resetAllSync = (): void => {
      for (const rec of this.pendingSyncSpeaks.splice(0)) {
        rec.resolveReady();
      }
      this.roundSpokenByPetSay.clear();
      this.pendingUnpairedFishSpeaks.length = 0;
      this.recentUnpairedChunkNorms.length = 0;
    };

    const lookupEntry = (itemId?: string, outputIndex?: number): TrackedCall | undefined => {
      if (itemId && tracked.has(itemId)) return tracked.get(itemId);
      if (typeof outputIndex === 'number') {
        const mappedId = indexToId.get(outputIndex);
        if (mappedId) return tracked.get(mappedId);
      }
      return undefined;
    };

    return {
      externalizes: () => false,

      onEvent: (event: StreamEvent) => {
        if (event.type === 'response.created') {
          this.syncModeChange();
          this.currentRoundId += 1;
          resetForNewRound();
          this.speaker.prewarm(event.type);
          return;
        }

        if (event.type === 'response.in_progress') {
          this.speaker.prewarm(event.type);
          return;
        }

        if (event.type === 'response.output_item.added') {
          const item = event.item;
          if (!item || item.type !== 'function_call') return;

          if (item.name === 'pet_quiet') {
            this.speaker.hush('pet_quiet');
            return;
          }

          let targetKey: string | null = null;
          let isFishSpeak = false;
          let auditOnly = false;
          let syncRecord: SyncSpeakRecord | undefined;
          let unpairedRecord: UnpairedFishSpeak | undefined;
          let pairedFishSpeak: UnpairedFishSpeak | undefined;

          if (item.name === 'fish_speak') {
            if (!this.opts.cfg.syncBubble) return;
            targetKey = 'text';
            isFishSpeak = true;
            let resolveReady!: () => void;
            const firstAudio = new Promise<void>((res) => {
              resolveReady = res;
            });
            syncRecord = { firstAudio, resolveReady, linked: false };
            this.pendingSyncSpeaks.push(syncRecord);
            unpairedRecord = {
              roundId: this.currentRoundId,
              at: Date.now(),
              cleaned: '',
              norm: '',
              chunkNorms: [],
            };
            this.pendingUnpairedFishSpeaks.push(unpairedRecord);
          } else if (item.name === 'pet_say') {
            this.pruneStaleSyncState();
            if (this.opts.cfg.syncBubble && this.pendingUnpairedFishSpeaks.length > 0) {
              pairedFishSpeak = this.pendingUnpairedFishSpeaks.shift()!;
              targetKey = 'script';
              auditOnly = true;
            } else {
              targetKey = 'script';
            }
          } else if (item.name === 'pet_ask' && this.opts.cfg.speakAsk) {
            targetKey = 'question';
          }
          if (!targetKey) return;

          if (!auditOnly) {
            this.speaker.prewarm('output_item.added');
          }

          const entry: TrackedCall = {
            id: item.id,
            toolName: item.name,
            targetKey,
            isFishSpeak,
            auditOnly,
            rawAccumulated: '',
            currentPresetId: null,
            ...(syncRecord ? { syncRecord } : {}),
            ...(unpairedRecord ? { unpairedRecord } : {}),
            ...(pairedFishSpeak ? { pairedFishSpeak } : {}),
            extractor: new JsonStringFieldExtractor(targetKey),
            chunker: new SentenceChunker({
              minChars: this.opts.cfg.chunkMinChars,
              maxChars: this.opts.cfg.chunkMaxChars,
            }),
          };
          tracked.set(item.id, entry);
          indexToId.set(event.output_index, item.id);

          if (typeof item.arguments === 'string' && item.arguments) {
            feedDelta(entry, item.arguments);
          }
          return;
        }

        if (event.type === 'response.function_call_arguments.delta') {
          const entry = lookupEntry(event.item_id, event.output_index);
          if (entry) feedDelta(entry, event.delta);
          return;
        }

        if (event.type === 'response.function_call_arguments.done') {
          const entry = lookupEntry(event.item_id, event.output_index);
          if (entry) finishEntry(entry, event.arguments);
          return;
        }

        if (event.type === 'response.output_item.done') {
          const item = event.item;
          if (!item || item.type !== 'function_call') return;
          const entry = lookupEntry(item.id, event.output_index);
          if (entry) finishEntry(entry, typeof item.arguments === 'string' ? item.arguments : undefined);
        }
      },

      onRoundEnd: () => {
        for (const entry of [...tracked.values()]) {
          finishEntry(entry);
        }
        indexToId.clear();
      },

      onAbort: (reason: string) => {
        tracked.clear();
        indexToId.clear();
        resetAllSync();
        this.speaker.hush(reason || 'abort');
      },
    };
  }

  private pruneStaleSyncState(now = Date.now()): void {
    while (
      this.pendingUnpairedFishSpeaks.length > 0 &&
      now - this.pendingUnpairedFishSpeaks[0]!.at > SYNC_BUDGET_TTL_MS
    ) {
      this.pendingUnpairedFishSpeaks.shift();
    }
    while (
      this.recentUnpairedChunkNorms.length > 0 &&
      now - this.recentUnpairedChunkNorms[0]!.at > RECENT_UNPAIRED_TTL_MS
    ) {
      this.recentUnpairedChunkNorms.shift();
    }
  }

  onTurnEnded(): void {
    for (const rec of this.pendingSyncSpeaks.splice(0)) {
      rec.resolveReady();
    }
    const now = Date.now();
    for (const unpaired of this.pendingUnpairedFishSpeaks.splice(0)) {
      const uniqueNorms = new Set<string>(unpaired.chunkNorms);
      if (unpaired.norm) uniqueNorms.add(unpaired.norm);
      for (const norm of uniqueNorms) {
        if (norm) this.recentUnpairedChunkNorms.push({ norm, at: now });
      }
    }
    this.roundSpokenByPetSay.clear();
    this.pruneStaleSyncState(now);
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.appliedSyncBubble = Boolean(this.opts.cfg.syncBubble);
    if (this.syncTimer) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => this.syncModeChange(), 1000);
    this.syncTimer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    for (const rec of this.pendingSyncSpeaks.splice(0)) {
      rec.resolveReady();
    }
    this.roundSpokenByPetSay.clear();
    this.pendingUnpairedFishSpeaks.length = 0;
    this.recentUnpairedChunkNorms.length = 0;
    this.speaker.hush('world_stop');
    this.host = null;
    this.runtimeSpeedOverride = null;
  }

  getHost(): WorldHost | null {
    return this.host;
  }

  panelState(): FishPanelState {
    const cfg = this.opts.cfg;
    let keySet = false;
    let keyMask = '';
    let keyError: string | null = null;

    if (this.opts.keyStore.has()) {
      try {
        const plain = this.opts.keyStore.read();
        keySet = Boolean(plain);
        keyMask = plain ? this.opts.keyStore.mask() : '';
      } catch (err) {
        keyError = err instanceof Error ? err.message : String(err);
      }
    }

    const active = resolveActivePreset(cfg);
    const speaker = this.speaker.getStatus();
    const ready = Boolean(cfg.enabled && keySet && active && speaker.ffplayPath);

    return {
      ready,
      enabled: cfg.enabled,
      keySet,
      keyMask,
      keyError,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      format: cfg.format,
      latency: normalizeLatency(cfg.model, cfg.latency),
      syncBubble: Boolean(cfg.syncBubble),
      enableEmotionTags: Boolean(cfg.enableEmotionTags),
      enableEmotionPresetSwitch: Boolean(cfg.enableEmotionPresetSwitch),
      activePresetId: active?.id ?? '',
      presets: (Array.isArray(cfg.presets) ? cfg.presets : []).map((p) => ({ ...p })),
      speaker,
    };
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const en = language === 'en';
    const state = this.panelState();
    const active = resolveActivePreset(this.opts.cfg);

    const lampState: WorldLamp['state'] =
      !state.enabled || !state.keySet || !active || !state.speaker.ffplayPath
        ? 'offline'
        : state.speaker.lastError || state.keyError
          ? 'error'
          : 'online';

    const lampHint = !state.enabled
      ? en ? 'Disabled' : '未启用'
      : state.keyError
        ? state.keyError
        : !state.keySet
          ? en ? 'API Key not set' : '尚未保存 Fish Audio API Key'
          : !active
            ? en ? 'No valid voice preset' : '未配置有效音色预设'
            : !state.speaker.ffplayPath
              ? en ? 'ffplay not found' : '未检测到 ffplay'
              : state.speaker.lastError
                ? state.speaker.lastError
                : en ? `Ready (${state.model})` : `就绪 (${state.model})`;

    return {
      label: en ? 'Fish Audio Stream Voice' : 'Fish Audio 极速语音',
      lamps: [{ label: 'Fish Audio', state: lampState, hint: lampHint }],
      badges: [
        {
          label: en ? 'Voice' : '音色',
          value: active?.name ?? (en ? 'None' : '未选'),
          tone: state.ready ? 'on' : 'off',
        },
        {
          label: en ? 'Model' : '模型',
          value: state.model || 's3-pro-free',
          tone: 'plain',
        },
        {
          label: en ? 'Mode' : '模式',
          value: state.syncBubble ? (en ? 'Sync' : '音画同步') : en ? 'Turbo' : '极速抢跑',
          tone: state.syncBubble ? 'on' : 'plain',
        },
      ],
      panels: [
        {
          id: 'control',
          title: en ? 'Voice & Key' : '语音与密钥',
          description: en
            ? 'Live status, encrypted API key, audition and mute.'
            : '运行状态、加密保存 API Key、一键试听与立即静音。',
          getMethods: ['state'],
        },
        {
          id: 'presets',
          title: en ? 'Voice Presets' : '音色预设',
          description: en
            ? 'Manage multiple Fish Audio reference_id presets, speed and volume.'
            : '管理多套 Fish Audio 音色预设（reference_id、语速与音量），支持逐条试听与切换。',
          getMethods: ['state'],
        },
      ],
      promptDocs: [
        {
          key: `worlds.${FISH_VOICE_ID}.envPrompt`,
          title: en ? 'Fish Audio Stream Voice · Env Prompt' : 'Fish Audio 极速语音 · 环境提示词',
          description: en
            ? 'Tells the pet available presets and when to call fish_voice_switch.'
            : '告知桌宠当前音色预设及何时调用 fish_voice_switch。',
          path: ENV_PROMPT_PATH,
          role: 'envPrompt',
          vars: [
            { name: 'fishVoice.active', description: en ? 'Active preset & speed' : '当前生效音色与语速' },
            { name: 'fishVoice.presets', description: en ? 'Available presets list' : '全部可用音色预设列表' },
            { name: 'fishVoice.state', description: en ? 'Voice service status' : '语音服务就绪状态' },
            { name: 'fishVoice.mode', description: en ? 'Current audio-bubble sync mode' : '当前音画同步模式说明' },
          ],
        },
      ],
      config: configGroups(language),
      invoke: async (_panel, method, args) => this.handleWebUiInvoke(method, args),
    };
  }

  private async handleWebUiInvoke(method: string, args: unknown[]): Promise<unknown> {
    if (method === 'state') {
      return this.panelState();
    }

    if (method === 'saveKey') {
      const rawKey = String(args[0] ?? '').trim();
      const mask = this.opts.keyStore.save(rawKey);
      this.opts.cfg.keyMask = mask;
      this.opts.persist({ keyMask: mask });
      return this.panelState();
    }

    if (method === 'clearKey') {
      this.opts.keyStore.clear();
      this.opts.cfg.keyMask = '';
      this.opts.persist({ keyMask: '' });
      return this.panelState();
    }

    if (method === 'hush') {
      this.speaker.hush('webui');
      return this.panelState();
    }

    if (method === 'setSyncBubble') {
      const next = Boolean(args[0]);
      this.opts.cfg.syncBubble = next;
      this.opts.persist({ syncBubble: next });
      this.syncModeChange();
      return this.panelState();
    }

    if (method === 'setEmotionOptions') {
      const patch = (args[0] ?? {}) as {
        enableEmotionTags?: boolean;
        enableEmotionPresetSwitch?: boolean;
      };
      const next: DeepPartial<FishVoiceConfigSection> = {};
      if (typeof patch.enableEmotionTags === 'boolean') {
        this.opts.cfg.enableEmotionTags = patch.enableEmotionTags;
        next.enableEmotionTags = patch.enableEmotionTags;
      }
      if (typeof patch.enableEmotionPresetSwitch === 'boolean') {
        this.opts.cfg.enableEmotionPresetSwitch = patch.enableEmotionPresetSwitch;
        next.enableEmotionPresetSwitch = patch.enableEmotionPresetSwitch;
      }
      if (Object.keys(next).length > 0) {
        this.opts.persist(next);
      }
      return this.panelState();
    }

    if (method === 'testSpeak') {
      const text = String(args[0] ?? '');
      const presetId = typeof args[1] === 'string' && args[1].trim() ? args[1].trim() : undefined;
      const speed = typeof args[2] === 'number' && Number.isFinite(args[2]) ? args[2] : undefined;
      const res = await this.speaker.speakTest(text, { presetId, speed });
      return { ...res, state: this.panelState() };
    }

    if (method === 'selectPreset') {
      const presetId = String(args[0] ?? '').trim();
      const presets = Array.isArray(this.opts.cfg.presets) ? this.opts.cfg.presets : [];
      const found = presets.find((p) => p.id === presetId);
      if (!found) {
        throw new Error(`找不到音色预设: ${presetId || '(空)'}`);
      }
      this.opts.cfg.activePresetId = found.id;
      this.runtimeSpeedOverride = null;
      this.opts.persist({ activePresetId: found.id });
      return this.panelState();
    }

    if (method === 'upsertPreset') {
      const raw = (args[0] ?? {}) as Partial<FishVoicePreset>;
      const name = String(raw.name ?? '').trim();
      const referenceId = String(raw.referenceId ?? '').trim();
      if (!name) throw new Error('音色名称不能为空');
      if (!referenceId) throw new Error('Fish Audio reference_id 不能为空');

      const rawId = String(raw.id ?? '').trim();
      const safeId = rawId
        ? rawId.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '')
        : '';
      const id = safeId || `voice-${Date.now().toString(36)}`;

      const presets = Array.isArray(this.opts.cfg.presets) ? [...this.opts.cfg.presets] : [];
      const idx = presets.findIndex((p) => p.id === id);
      const existingTriggers = idx >= 0 ? presets[idx]?.emotionTriggers : undefined;

      const nextPreset: FishVoicePreset = {
        id,
        name,
        referenceId,
        speed: clampSpeed(Number(raw.speed ?? 1.0)),
        volume: clampVolume(Number(raw.volume ?? 1.0)),
        description: String(raw.description ?? '').trim(),
      };

      // 只有显式传了 emotionTriggers 才改写，避免老调用把已有触发词清空
      const hasTriggerInput = Object.prototype.hasOwnProperty.call(raw, 'emotionTriggers');
      const triggers = hasTriggerInput
        ? normalizeEmotionTriggers(raw.emotionTriggers)
        : Array.isArray(existingTriggers)
          ? normalizeEmotionTriggers(existingTriggers)
          : [];
      if (triggers.length > 0) {
        nextPreset.emotionTriggers = triggers;
      }

      if (idx >= 0) {
        presets[idx] = nextPreset;
      } else {
        presets.push(nextPreset);
      }

      this.opts.cfg.presets = presets;
      if (!this.opts.cfg.activePresetId || !presets.some((p) => p.id === this.opts.cfg.activePresetId)) {
        this.opts.cfg.activePresetId = id;
      }
      this.opts.persist({
        presets,
        activePresetId: this.opts.cfg.activePresetId,
      });
      return this.panelState();
    }

    if (method === 'deletePreset') {
      const presetId = String(args[0] ?? '').trim();
      const presets = Array.isArray(this.opts.cfg.presets) ? [...this.opts.cfg.presets] : [];
      if (presets.length <= 1) {
        throw new Error('至少保留一个音色预设');
      }
      const next = presets.filter((p) => p.id !== presetId);
      if (next.length === presets.length) {
        throw new Error(`找不到要删除的音色预设: ${presetId}`);
      }
      this.opts.cfg.presets = next;
      if (this.opts.cfg.activePresetId === presetId) {
        this.opts.cfg.activePresetId = next[0]!.id;
        this.runtimeSpeedOverride = null;
      }
      this.opts.persist({
        presets: next,
        activePresetId: this.opts.cfg.activePresetId,
      });
      return this.panelState();
    }

    throw new Error(`不支持的控制面板方法: ${method}`);
  }
}
