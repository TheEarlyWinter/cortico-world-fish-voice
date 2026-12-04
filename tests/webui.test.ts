import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { WorldHost } from 'cortico/core/types.ts';
import {
  FISH_VOICE,
  FishKeyStore,
  FishVoiceWorld,
  MODE_EVENT,
  type AudioPlayer,
  type FishPanelState,
} from '../src/index.ts';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fish-voice-webui-'));
  tempDirs.push(dir);
  return dir;
}

const VALID_MP3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Module 3: FishVoiceWorld.webUi() & RPC invoke', () => {
  it('exposes lamps, badges, panels, promptDocs, and config in zh and en', () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    const keyStore = new FishKeyStore({ dataDir: dir });
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
    });

    const zhUi = world.webUi('zh');
    expect(zhUi.label).toBe('Fish Audio 极速语音');
    expect(zhUi.lamps?.[0]?.state).toBe('offline');
    expect(zhUi.panels?.map((p) => p.id)).toEqual(['control', 'presets']);
    expect(zhUi.promptDocs?.[0]?.key).toBe('worlds.fish-voice.envPrompt');
    expect(zhUi.config).toHaveLength(2);

    const enUi = world.webUi('en');
    expect(enUi.label).toBe('Fish Audio Stream Voice');
    expect(enUi.panels?.map((p) => p.title)).toEqual(['Voice & Key', 'Voice Presets']);
  });

  it('handles saveKey/clearKey without leaking plaintext key and updates lamp state', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    const keyStore = new FishKeyStore({ dataDir: dir });
    const persisted: unknown[] = [];
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: (patch) => persisted.push(patch),
    });

    const ui = world.webUi('zh');
    const rawSecret = 'sk-fish-webuiSecret1234567890';
    const savedState = (await ui.invoke!('control', 'saveKey', [rawSecret])) as FishPanelState;

    expect(savedState.keySet).toBe(true);
    expect(savedState.keyMask).toBe('sk-f…7890');
    expect(JSON.stringify(savedState)).not.toContain(rawSecret);
    expect(persisted).toContainEqual({ keyMask: 'sk-f…7890' });

    const onlineUi = world.webUi('zh');
    if (savedState.speaker.ffplayPath) {
      expect(onlineUi.lamps?.[0]?.state).toBe('online');
    }

    const clearedState = (await ui.invoke!('control', 'clearKey', [])) as FishPanelState;
    expect(clearedState.keySet).toBe(false);
    expect(clearedState.keyMask).toBe('');
    expect(world.webUi('zh').lamps?.[0]?.state).toBe('offline');
  });

  it('handles upsertPreset, selectPreset, and deletePreset with guards', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    const keyStore = new FishKeyStore({ dataDir: dir });
    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
    });

    const ui = world.webUi('zh');

    // 新增预设
    const afterAdd = (await ui.invoke!('presets', 'upsertPreset', [
      {
        id: 'story',
        name: '讲故事',
        referenceId: 'ref-story-001',
        speed: 0.85,
        volume: 1.2,
        description: '轻柔慢速',
      },
    ])) as FishPanelState;

    expect(afterAdd.presets).toHaveLength(2);
    expect(afterAdd.presets.find((p) => p.id === 'story')?.speed).toBe(0.85);

    // 切换当前预设
    const afterSelect = (await ui.invoke!('presets', 'selectPreset', ['story'])) as FishPanelState;
    expect(afterSelect.activePresetId).toBe('story');

    // 更新已有预设（超范围语速会被钳制）
    const afterUpdate = (await ui.invoke!('presets', 'upsertPreset', [
      {
        id: 'story',
        name: '讲故事Pro',
        referenceId: 'ref-story-002',
        speed: 5.0,
        volume: 1.0,
        description: '更新说明',
      },
    ])) as FishPanelState;
    expect(afterUpdate.presets).toHaveLength(2);
    expect(afterUpdate.presets.find((p) => p.id === 'story')?.speed).toBe(2.0);

    // 删除当前预设后，activePresetId 自动回落到剩余预设
    const afterDel = (await ui.invoke!('presets', 'deletePreset', ['story'])) as FishPanelState;
    expect(afterDel.presets).toHaveLength(1);
    expect(afterDel.activePresetId).toBe('yinshui');

    // 仅剩最后 1 个时拒绝删除
    await expect(ui.invoke!('presets', 'deletePreset', ['yinshui'])).rejects.toThrow(/至少保留一个音色预设/);
  });

  it('handles testSpeak and hush via RPC', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    const keyStore = new FishKeyStore({ dataDir: dir });
    keyStore.save('sk-fish-rpcTestKey1234567890');

    const spoken: string[] = [];
    let stopCount = 0;
    const player: AudioPlayer = {
      isAvailable: () => true,
      stop: () => {
        stopCount += 1;
      },
      play: async () => {},
    };

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: () => {},
      player,
      synthImpl: async (req) => {
        spoken.push(req.text);
        return { audio: VALID_MP3, format: 'mp3', elapsedMs: 12 };
      },
    });

    const ui = world.webUi('zh');
    const testRes = (await ui.invoke!('control', 'testSpeak', ['试听一句吧'])) as {
      ok: boolean;
      elapsedMs?: number;
      state: FishPanelState;
    };

    expect(testRes.ok).toBe(true);
    expect(testRes.elapsedMs).toBe(12);
    expect(spoken).toEqual(['试听一句吧']);

    const stopsBefore = stopCount;
    await ui.invoke!('control', 'hush', []);
    expect(stopCount).toBeGreaterThan(stopsBefore);
  });

  it('toggles syncBubble via setSyncBubble RPC, updates badge, persists config, and pushes MODE_EVENT', async () => {
    const dir = makeTempDir();
    const cfg = FISH_VOICE.defaults();
    cfg.enabled = true;
    const keyStore = new FishKeyStore({ dataDir: dir });
    const persisted: unknown[] = [];
    const pushedEvents: Array<{ event: { type: string; text?: string }; opts?: { trigger?: string } }> = [];

    const world = new FishVoiceWorld({
      cfg,
      dataDir: dir,
      keyStore,
      persist: (patch) => persisted.push(patch),
    });

    await world.start({
      pushEvent: (async (e, opts) => {
        pushedEvents.push({ event: e, opts });
        return { ...e, cursor: 1, origin: 'internal' } as never;
      }) as WorldHost['pushEvent'],
    } as unknown as WorldHost);

    try {
      expect(world.webUi('zh').badges?.find((b) => b.label === '模式')?.value).toBe('极速抢跑');

      const ui = world.webUi('zh');
      const onState = (await ui.invoke!('control', 'setSyncBubble', [true])) as FishPanelState;
      expect(onState.syncBubble).toBe(true);
      expect(persisted).toContainEqual({ syncBubble: true });
      expect(world.webUi('zh').badges?.find((b) => b.label === '模式')?.value).toBe('音画同步');
      expect(pushedEvents).toHaveLength(1);
      expect(pushedEvents[0]?.event.type).toBe(MODE_EVENT);
      expect(pushedEvents[0]?.event.text).toContain('音画同步模式已开启');
      expect(pushedEvents[0]?.opts?.trigger).toBe('piggyback');

      const offState = (await ui.invoke!('control', 'setSyncBubble', [false])) as FishPanelState;
      expect(offState.syncBubble).toBe(false);
      expect(persisted).toContainEqual({ syncBubble: false });
      expect(pushedEvents).toHaveLength(2);
      expect(pushedEvents[1]?.event.text).toContain('音画同步模式已关闭');
    } finally {
      await world.stop();
    }
  });

  it('builds valid dist/webui.js and dist/webui.css exporting control and presets panels', async () => {
    const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
    const jsPath = join(root, 'dist', 'webui.js');
    const cssPath = join(root, 'dist', 'webui.css');

    expect(existsSync(jsPath)).toBe(true);
    expect(existsSync(cssPath)).toBe(true);

    const mod = (await import(pathToFileURL(jsPath).href)) as {
      default?: { panels?: Record<string, { mount?: unknown }> };
    };
    expect(typeof mod.default?.panels?.control?.mount).toBe('function');
    expect(typeof mod.default?.panels?.presets?.mount).toBe('function');
  });
});
