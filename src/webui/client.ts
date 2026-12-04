import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { FishPanelState } from '../world.ts';
import './style.css';

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stateLabel(state: FishPanelState['speaker']['state'], en: boolean): string {
  if (state === 'speaking') return en ? 'Speaking' : '播报中';
  if (state === 'error') return en ? 'Error' : '异常';
  return en ? 'Idle' : '空闲就绪';
}

const controlPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx;
    const en = ctx.language === 'en';
    const msg = ui.msgline();

    let current: FishPanelState | null = null;
    let refreshing = false;

    const showMsg = (text: string, bad = false): void => {
      msg.textContent = text;
      msg.classList.toggle('bad', bad);
    };

    const call = async <T = FishPanelState>(method: string, args: unknown[] = []): Promise<T | null> => {
      try {
        const res = await ctx.invoke<T>(method, args);
        return res;
      } catch (err) {
        showMsg(errorText(err), true);
        return null;
      }
    };

    // 1. 状态卡片
    const statusSheet = ui.sheet({
      title: en ? 'Streaming Status' : '流式语音状态',
      desc: en ? 'Zero-temp-file outputTap pipeline using Fish Audio + ffplay.' : '订阅主对话流边吐字边合成，ffplay 内存直播无临时文件。',
    });
    const statGrid = ui.statgrid();
    const envMsg = ui.msgline();
    const syncRow = ui.rowbar();
    const syncBtn = ui.button(en ? 'Audio-Bubble Sync: OFF' : '音画同步：加载中…', {
      variant: 'primary',
      onClick: () => void handleToggleSync(),
    });
    const syncDesc = ui.msgline();
    syncRow.append(syncBtn);

    // 情绪语气与声线路由开关（与音画同步无关，可独立开关）
    const emotionRow = ui.rowbar();
    const emotionTagsBtn = ui.button(en ? 'Emotion Tags: ...' : '情绪语气标签：加载中…', {
      onClick: () => void handleToggleEmotion('tags'),
    });
    const emotionSwitchBtn = ui.button(en ? 'Emotion Voice: ...' : '按情绪切声线：加载中…', {
      onClick: () => void handleToggleEmotion('switch'),
    });
    emotionRow.append(emotionTagsBtn, emotionSwitchBtn);

    statusSheet.body.append(statGrid, envMsg, syncRow, syncDesc, emotionRow);

    // 2. API Key 卡片
    const keySheet = ui.sheet({
      title: 'Fish Audio API Key',
      desc: en
        ? 'Encrypted in secrets/api-key.bin (AES-256-GCM), never written to config.json.'
        : '通过 AES-256-GCM 加密保存在 secrets/api-key.bin，绝不写进 config.json。',
    });
    const keyInput = ui.input({
      type: 'password',
      cls: 'mono',
      placeholder: en ? 'Paste sk-fish-... API Key' : '粘贴 Fish Audio API Key (sk-fish-...)',
      onCommit: () => void handleSaveKey(),
    });
    const keyRow = ui.rowbar();
    const saveKeyBtn = ui.button(en ? 'Save Key' : '保存密钥', {
      variant: 'primary',
      onClick: () => void handleSaveKey(),
    });
    const clearKeyBtn = ui.button(en ? 'Clear Key' : '清除密钥', {
      variant: 'danger',
      onClick: () => void handleClearKey(),
    });
    const keyStatusLine = ui.msgline();
    keyRow.append(saveKeyBtn, clearKeyBtn);
    keySheet.body.append(ui.field(en ? 'API Key' : '密钥', keyInput), keyRow, keyStatusLine);

    // 3. 试听与静音卡片
    const testSheet = ui.sheet({
      title: en ? 'Audition & Mute' : '一键试听与静音',
      desc: en ? 'Verify active voice preset, speed, s3-pro-free header and ffplay.' : '验证当前预设、语速、s3-pro-free 请求头与本机扬声器。',
    });
    const testInput = ui.input({
      value: en
        ? 'Hello! Fish Audio streaming voice is ready.'
        : '基操勿六，Fish Audio 极速流式语音已经就绪啦。',
      onCommit: () => void handleTestSpeak(),
    });
    const testRow = ui.rowbar();
    const testBtn = ui.button(en ? 'Speak Now' : '一键试听', {
      variant: 'primary',
      onClick: () => void handleTestSpeak(),
    });
    const hushBtn = ui.button(en ? 'Mute Now' : '立即静音', {
      onClick: () => void handleHush(),
    });
    testRow.append(testBtn, hushBtn);
    testSheet.body.append(ui.field(en ? 'Sample Line' : '试听台词', testInput), testRow);

    root.append(statusSheet.el, keySheet.el, testSheet.el, msg);

    const render = (s: FishPanelState): void => {
      current = s;
      const activePreset = s.presets.find((p) => p.id === s.activePresetId);
      statGrid.replaceChildren(
        ui.stat({
          k: en ? 'Pipeline' : '通道状态',
          v: s.ready ? stateLabel(s.speaker.state, en) : en ? 'Not Ready' : '未就绪',
          accent: s.ready,
        }),
        ui.stat({
          k: en ? 'Model' : '模型',
          v: s.model || 's3-pro-free',
        }),
        ui.stat({
          k: en ? 'Active Preset' : '当前音色',
          v: activePreset?.name ?? (en ? 'None' : '未选'),
        }),
        ui.stat({
          k: en ? 'First-Byte' : '首包延迟',
          v:
            s.speaker.lastFirstByteMs !== null
              ? `${s.speaker.lastFirstByteMs} ms`
              : s.speaker.lastElapsedMs !== null
                ? `${s.speaker.lastElapsedMs} ms`
                : '—',
        }),
      );

      if (s.speaker.lastError) {
        envMsg.textContent = `${en ? 'Last error: ' : '最近错误：'}${s.speaker.lastError}`;
        envMsg.classList.add('bad');
      } else if (!s.speaker.ffplayPath) {
        envMsg.textContent = en
          ? 'ffplay not found — configure ffmpeg directory in Settings tab.'
          : '未检测到 ffplay，请到配置分组里填写 ffmpeg 目录或加入系统 PATH。';
        envMsg.classList.add('bad');
      } else {
        envMsg.textContent = `${en ? 'Player: ' : '播放器：'}${s.speaker.ffplayPath} · ${
          en ? 'Queue' : '排队'
        } ${s.speaker.queueDepth}`;
        envMsg.classList.remove('bad');
      }

      if (s.syncBubble) {
        syncBtn.textContent = en
          ? 'Audio-Bubble Sync: ON (Switch to Turbo)'
          : '音画同步：已开启（切回极速抢跑）';
        syncBtn.classList.add('primary');
        syncDesc.textContent = en
          ? 'Bubble waits ~0.6-0.9s until voice starts playing so text and audio appear together.'
          : '先等首帧出声再弹气泡，声画齐发（文字多等约 0.6–0.9 秒）。';
      } else {
        syncBtn.textContent = en
          ? 'Audio-Bubble Sync: OFF (Enable Sync)'
          : '音画同步：已关闭（点击开启声画齐发）';
        syncBtn.classList.remove('primary');
        syncDesc.textContent = en
          ? 'Bubble pops up immediately while Fish Audio streams right behind.'
          : '气泡立刻弹出，Fish Audio 语音后台极速抢跑。';
      }

      if (s.keyError) {
        keyStatusLine.textContent = s.keyError;
        keyStatusLine.classList.add('bad');
      } else if (s.keySet) {
        keyStatusLine.textContent = `${en ? 'Saved Key: ' : '当前密钥：'}${s.keyMask}`;
        keyStatusLine.classList.remove('bad');
        keyInput.placeholder = en ? `Saved (${s.keyMask}) — paste new key to replace` : `已保存 (${s.keyMask})，粘贴新密钥可覆盖`;
      } else {
        keyStatusLine.textContent = en ? 'No API Key saved yet.' : '尚未保存 API Key。';
        keyStatusLine.classList.remove('bad');
        keyInput.placeholder = en ? 'Paste sk-fish-... API Key' : '粘贴 Fish Audio API Key (sk-fish-...)';
      }
      clearKeyBtn.disabled = !s.keySet;

      emotionTagsBtn.textContent = s.enableEmotionTags
        ? en ? 'Emotion Tags: ON' : '情绪语气标签：已开启'
        : en ? 'Emotion Tags: OFF' : '情绪语气标签：已关闭';
      emotionTagsBtn.classList.toggle('primary', s.enableEmotionTags);

      emotionSwitchBtn.textContent = s.enableEmotionPresetSwitch
        ? en ? 'Emotion Voice: ON' : '按情绪切声线：已开启'
        : en ? 'Emotion Voice: OFF' : '按情绪切声线：已关闭';
      emotionSwitchBtn.classList.toggle('primary', s.enableEmotionPresetSwitch);
    };

    const refresh = async (): Promise<void> => {
      if (refreshing) return;
      refreshing = true;
      try {
        const res = await ctx.invoke<FishPanelState>('state');
        render(res);
      } catch (err) {
        if (!current) showMsg(errorText(err), true);
      } finally {
        refreshing = false;
      }
    };

    async function handleSaveKey(): Promise<void> {
      const val = keyInput.value.trim();
      if (!val) {
        showMsg(en ? 'Enter an API Key first.' : '请先输入 API Key。', true);
        return;
      }
      const lock = ui.disable(saveKeyBtn, clearKeyBtn, keyInput);
      try {
        const next = await call<FishPanelState>('saveKey', [val]);
        if (next) {
          keyInput.value = '';
          render(next);
          showMsg(en ? 'API Key saved securely.' : 'API Key 已加密保存。');
          ui.toast(en ? 'Key saved' : '密钥已保存', 'ok');
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }

    async function handleClearKey(): Promise<void> {
      const ok = await ui.confirm({
        title: en ? 'Clear Fish Audio API Key?' : '清除 Fish Audio API Key？',
        body: en ? 'Voice synthesis will pause until a new key is saved.' : '清除后流式语音会暂停，直到重新保存密钥。',
        danger: true,
      });
      if (!ok) return;
      const lock = ui.disable(saveKeyBtn, clearKeyBtn);
      try {
        const next = await call<FishPanelState>('clearKey');
        if (next) {
          render(next);
          showMsg(en ? 'API Key cleared.' : '密钥已清除。');
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }

    async function handleTestSpeak(): Promise<void> {
      const line = testInput.value.trim();
      const lock = ui.disable(testBtn);
      showMsg(en ? 'Synthesizing...' : '正在合成试听…');
      try {
        const res = await call<{
          ok: boolean;
          elapsedMs?: number;
          firstByteMs?: number;
          error?: string;
          state: FishPanelState;
        }>('testSpeak', [line]);
        if (!res) return;
        render(res.state);
        if (res.ok) {
          const timing =
            res.firstByteMs !== undefined
              ? en
                ? `TTFA ${res.firstByteMs} ms · total ${res.elapsedMs ?? 0} ms`
                : `首包 ${res.firstByteMs} ms · 总耗时 ${res.elapsedMs ?? 0} ms`
              : en
                ? `${res.elapsedMs ?? 0} ms`
                : `合成耗时 ${res.elapsedMs ?? 0} ms`;
          showMsg(en ? `Audition finished (${timing}).` : `试听完成（${timing}）。`);
        } else {
          showMsg(res.error ?? (en ? 'Audition failed.' : '试听失败。'), true);
        }
      } finally {
        lock.dispose();
      }
    }

    async function handleHush(): Promise<void> {
      const next = await call<FishPanelState>('hush');
      if (next) {
        render(next);
        showMsg(en ? 'Playback muted and queue cleared.' : '已静音并清空待播队列。');
      }
    }

    async function handleToggleEmotion(which: 'tags' | 'switch'): Promise<void> {
      if (!current) return;
      const patch =
        which === 'tags'
          ? { enableEmotionTags: !current.enableEmotionTags }
          : { enableEmotionPresetSwitch: !current.enableEmotionPresetSwitch };
      try {
        const next = await call<FishPanelState>('setEmotionOptions', [patch]);
        if (!next) return;
        render(next);
        const text =
          which === 'tags'
            ? next.enableEmotionTags
              ? en ? 'Emotion tags ON' : '已开启情绪语气标签'
              : en ? 'Emotion tags OFF' : '已关闭情绪语气标签'
            : next.enableEmotionPresetSwitch
              ? en ? 'Emotion-driven voice ON' : '已开启按情绪切声线'
              : en ? 'Emotion-driven voice OFF' : '已关闭按情绪切声线';
        showMsg(text);
        ui.toast(text, 'ok');
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }

    async function handleToggleSync(): Promise<void> {
      if (!current) return;
      const target = !current.syncBubble;
      const lock = ui.disable(syncBtn);
      try {
        const next = await call<FishPanelState>('setSyncBubble', [target]);
        if (next) {
          render(next);
          const toastText = next.syncBubble
            ? en ? 'Audio-bubble sync ON' : '已开启音画同步'
            : en ? 'Switched to Turbo mode' : '已切回极速抢跑';
          showMsg(toastText);
          ui.toast(toastText, 'ok');
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }

    void refresh();
    ctx.interval(() => void refresh(), 2500);
  },
};

const presetsPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx;
    const en = ctx.language === 'en';
    const msg = ui.msgline();

    let state: FishPanelState | null = null;
    let editingId = '';

    const showMsg = (text: string, bad = false): void => {
      msg.textContent = text;
      msg.classList.toggle('bad', bad);
    };

    // 1. 预设列表卡片
    const listSheet = ui.sheet({
      title: en ? 'Configured Presets' : '音色预设列表',
      desc: en
        ? 'Switch active preset anytime or let the pet call fish_voice_switch.'
        : '点「使用」立即设为当前日常音色，或由猫娘按情绪调用 fish_voice_switch 自动切换。',
    });
    const listWrap = ui.h('div', 'fv-preset-list');
    listSheet.body.append(listWrap);

    // 2. 新增/编辑表单卡片
    const formSheet = ui.sheet({
      title: en ? 'Add / Edit Preset' : '新增 / 编辑音色预设',
      desc: en
        ? 'Leave Preset ID blank to auto-generate one from timestamp.'
        : '预设 ID 可留空自动生成；修改已有 ID 将覆盖更新对应预设。',
    });
    const grid = ui.h('div', 'fv-form-grid');
    const nameInput = ui.input({ placeholder: en ? 'e.g. Story Mode' : '例如：哈气傲娇 / 讲故事' });
    const idInput = ui.input({ cls: 'mono', placeholder: en ? 'Optional slug e.g. story' : '可选英文 ID，如 hiss / story' });
    const refInput = ui.input({ cls: 'mono', placeholder: en ? 'Fish Audio reference_id' : 'Fish Audio 模型 ID（reference_id）' });
    const speedInput = ui.input({ type: 'number', value: '1.0', placeholder: '0.5 ~ 2.0' });
    const volumeInput = ui.input({ type: 'number', value: '1.0', placeholder: '0.0 ~ 2.0' });
    const descInput = ui.input({ placeholder: en ? 'When to use this voice' : '场景说明（写给猫娘参考，如：微快傲娇语气）' });
    const triggerInput = ui.input({
      cls: 'mono',
      placeholder: en ? 'angry, pout, excited (comma separated)' : 'angry, pout, 生气, 哈气（逗号分隔）',
    });

    grid.append(
      ui.field(en ? 'Name *' : '音色名称 *', nameInput),
      ui.field(en ? 'Preset ID' : '预设 ID', idInput),
      ui.field('reference_id *', refInput),
      ui.field(en ? 'Speed (0.5-2.0)' : '语速 (0.5~2.0)', speedInput),
      ui.field(en ? 'Volume (0-2.0)' : '音量 (0~2.0)', volumeInput),
      ui.field(en ? 'Description' : '场景说明', descInput),
      ui.field(en ? 'Emotion triggers (optional)' : '触发情绪词（可选）', triggerInput),
    );

    const formRow = ui.rowbar();
    const saveBtn = ui.button(en ? 'Save Preset' : '保存预设', {
      variant: 'primary',
      onClick: () => void handleSavePreset(),
    });
    const resetBtn = ui.button(en ? 'Reset Form' : '清空表单', {
      onClick: () => clearForm(),
    });
    formRow.append(saveBtn, resetBtn);
    formSheet.body.append(grid, formRow);

    root.append(listSheet.el, formSheet.el, msg);

    function clearForm(): void {
      editingId = '';
      idInput.value = '';
      idInput.disabled = false;
      nameInput.value = '';
      refInput.value = '';
      speedInput.value = '1.0';
      volumeInput.value = '1.0';
      descInput.value = '';
      triggerInput.value = '';
    }

    function fillForm(p: FishPanelState['presets'][number]): void {
      editingId = p.id;
      idInput.value = p.id;
      idInput.disabled = true;
      nameInput.value = p.name;
      refInput.value = p.referenceId;
      speedInput.value = String(p.speed);
      volumeInput.value = String(p.volume);
      descInput.value = p.description ?? '';
      triggerInput.value = Array.isArray(p.emotionTriggers) ? p.emotionTriggers.join(', ') : '';
    }

    const renderList = (s: FishPanelState): void => {
      state = s;
      if (!s.presets.length) {
        listWrap.replaceChildren(ui.placeholder(en ? 'No presets yet.' : '暂无音色预设。'));
        return;
      }

      const cards = s.presets.map((p) => {
        const active = p.id === s.activePresetId;
        const card = ui.h('div', `fv-preset-card${active ? ' is-active' : ''}`);
        const head = ui.h('div', 'fv-preset-head');
        const title = ui.h('div', 'fv-preset-title');
        title.append(
          ui.h('span', null, p.name),
          ui.pill(active ? (en ? 'Active' : '当前使用') : p.id, active ? 'on' : 'plain'),
        );

        const btns = ui.rowbar();
        if (!active) {
          btns.append(
            ui.button(en ? 'Use' : '使用', {
              size: 'sm',
              variant: 'primary',
              onClick: () => void handleSelect(p.id),
            }),
          );
        }
        btns.append(
          ui.button(en ? 'Test' : '试听', {
            size: 'sm',
            onClick: () => void handleTestPreset(p.id),
          }),
          ui.button(en ? 'Edit' : '编辑', {
            size: 'sm',
            onClick: () => fillForm(p),
          }),
          ui.button(en ? 'Delete' : '删除', {
            size: 'sm',
            variant: 'danger',
            onClick: () => void handleDelete(p.id, p.name),
          }),
        );
        head.append(title, btns);

        const meta = ui.h('div', 'fv-preset-meta');
        meta.append(
          ui.h('span', 'fv-mono', `id: ${p.id}`),
          ui.h('span', 'fv-mono', `ref: ${p.referenceId}`),
          ui.h('span', null, `${en ? 'speed' : '语速'}: ${p.speed}x`),
          ui.h('span', null, `${en ? 'vol' : '音量'}: ${p.volume}x`),
        );

        card.append(head, meta);
        if (Array.isArray(p.emotionTriggers) && p.emotionTriggers.length > 0) {
          card.append(
            ui.h(
              'div',
              'fv-hint',
              `${en ? 'Emotion triggers' : '触发情绪'}：${p.emotionTriggers.join(', ')}`,
            ),
          );
        }
        if (p.description) {
          card.append(ui.h('div', 'fv-hint', p.description));
        }
        return card;
      });

      listWrap.replaceChildren(...cards);
    };

    const load = async (): Promise<void> => {
      try {
        const s = await ctx.invoke<FishPanelState>('state');
        renderList(s);
      } catch (err) {
        if (!state) showMsg(errorText(err), true);
      }
    };

    async function handleSelect(id: string): Promise<void> {
      try {
        const next = await ctx.invoke<FishPanelState>('selectPreset', [id]);
        renderList(next);
        showMsg(en ? `Switched to preset ${id}.` : `已切换音色预设：${id}`);
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }

    async function handleTestPreset(id: string): Promise<void> {
      showMsg(en ? 'Auditioning preset...' : '正在试听该音色…');
      try {
        const res = await ctx.invoke<{
          ok: boolean;
          elapsedMs?: number;
          firstByteMs?: number;
          error?: string;
          state: FishPanelState;
        }>('testSpeak', [
          en ? 'Testing this Fish Audio voice preset.' : '喂喂，这是音色预设试听测试。',
          id,
        ]);
        renderList(res.state);
        if (res.ok) {
          const timing =
            res.firstByteMs !== undefined
              ? en
                ? `TTFA ${res.firstByteMs} ms · total ${res.elapsedMs ?? 0} ms`
                : `首包 ${res.firstByteMs} ms · 总耗时 ${res.elapsedMs ?? 0} ms`
              : `${res.elapsedMs ?? 0} ms`;
          showMsg(en ? `Audition OK (${timing}).` : `试听成功（${timing}）。`);
        } else {
          showMsg(res.error ?? '试听失败', true);
        }
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }

    async function handleDelete(id: string, name: string): Promise<void> {
      const ok = await ui.confirm({
        title: en ? `Delete preset "${name}"?` : `删除音色预设「${name}」？`,
        danger: true,
      });
      if (!ok) return;
      try {
        const next = await ctx.invoke<FishPanelState>('deletePreset', [id]);
        if (editingId === id) clearForm();
        renderList(next);
        showMsg(en ? `Deleted preset "${name}".` : `已删除预设「${name}」。`);
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }

    async function handleSavePreset(): Promise<void> {
      const name = nameInput.value.trim();
      const referenceId = refInput.value.trim();
      if (!name || !referenceId) {
        showMsg(en ? 'Name and reference_id are required.' : '音色名称和 reference_id 为必填项。', true);
        return;
      }
      const lock = ui.disable(saveBtn);
      try {
        const next = await ctx.invoke<FishPanelState>('upsertPreset', [
          {
            id: editingId || idInput.value.trim(),
            name,
            referenceId,
            speed: Number(speedInput.value || '1'),
            volume: Number(volumeInput.value || '1'),
            description: descInput.value.trim(),
            emotionTriggers: triggerInput.value.trim(),
          },
        ]);
        renderList(next);
        clearForm();
        showMsg(en ? `Preset "${name}" saved.` : `预设「${name}」已保存。`);
        ui.toast(en ? 'Preset saved' : '预设已保存', 'ok');
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      } finally {
        lock.dispose();
      }
    }

    void load();
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    control: controlPanel,
    presets: presetsPanel,
  },
};

export default bundle;
