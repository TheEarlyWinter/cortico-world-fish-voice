// src/webui/client.ts
function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}
function stateLabel(state, en) {
  if (state === "speaking") return en ? "Speaking" : "\u64AD\u62A5\u4E2D";
  if (state === "error") return en ? "Error" : "\u5F02\u5E38";
  return en ? "Idle" : "\u7A7A\u95F2\u5C31\u7EEA";
}
var controlPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const en = ctx.language === "en";
    const msg = ui.msgline();
    let current = null;
    let refreshing = false;
    const showMsg = (text, bad = false) => {
      msg.textContent = text;
      msg.classList.toggle("bad", bad);
    };
    const call = async (method, args = []) => {
      try {
        const res = await ctx.invoke(method, args);
        return res;
      } catch (err) {
        showMsg(errorText(err), true);
        return null;
      }
    };
    const statusSheet = ui.sheet({
      title: en ? "Streaming Status" : "\u6D41\u5F0F\u8BED\u97F3\u72B6\u6001",
      desc: en ? "Zero-temp-file outputTap pipeline using Fish Audio + ffplay." : "\u8BA2\u9605\u4E3B\u5BF9\u8BDD\u6D41\u8FB9\u5410\u5B57\u8FB9\u5408\u6210\uFF0Cffplay \u5185\u5B58\u76F4\u64AD\u65E0\u4E34\u65F6\u6587\u4EF6\u3002"
    });
    const statGrid = ui.statgrid();
    const envMsg = ui.msgline();
    const syncRow = ui.rowbar();
    const syncBtn = ui.button(en ? "Audio-Bubble Sync: OFF" : "\u97F3\u753B\u540C\u6B65\uFF1A\u52A0\u8F7D\u4E2D\u2026", {
      variant: "primary",
      onClick: () => void handleToggleSync()
    });
    const syncDesc = ui.msgline();
    syncRow.append(syncBtn);
    const emotionRow = ui.rowbar();
    const emotionTagsBtn = ui.button(en ? "Emotion Tags: ..." : "\u60C5\u7EEA\u8BED\u6C14\u6807\u7B7E\uFF1A\u52A0\u8F7D\u4E2D\u2026", {
      onClick: () => void handleToggleEmotion("tags")
    });
    const emotionSwitchBtn = ui.button(en ? "Emotion Voice: ..." : "\u6309\u60C5\u7EEA\u5207\u58F0\u7EBF\uFF1A\u52A0\u8F7D\u4E2D\u2026", {
      onClick: () => void handleToggleEmotion("switch")
    });
    emotionRow.append(emotionTagsBtn, emotionSwitchBtn);
    statusSheet.body.append(statGrid, envMsg, syncRow, syncDesc, emotionRow);
    const keySheet = ui.sheet({
      title: "Fish Audio API Key",
      desc: en ? "Encrypted in secrets/api-key.bin (AES-256-GCM), never written to config.json." : "\u901A\u8FC7 AES-256-GCM \u52A0\u5BC6\u4FDD\u5B58\u5728 secrets/api-key.bin\uFF0C\u7EDD\u4E0D\u5199\u8FDB config.json\u3002"
    });
    const keyInput = ui.input({
      type: "password",
      cls: "mono",
      placeholder: en ? "Paste sk-fish-... API Key" : "\u7C98\u8D34 Fish Audio API Key (sk-fish-...)",
      onCommit: () => void handleSaveKey()
    });
    const keyRow = ui.rowbar();
    const saveKeyBtn = ui.button(en ? "Save Key" : "\u4FDD\u5B58\u5BC6\u94A5", {
      variant: "primary",
      onClick: () => void handleSaveKey()
    });
    const clearKeyBtn = ui.button(en ? "Clear Key" : "\u6E05\u9664\u5BC6\u94A5", {
      variant: "danger",
      onClick: () => void handleClearKey()
    });
    const keyStatusLine = ui.msgline();
    keyRow.append(saveKeyBtn, clearKeyBtn);
    keySheet.body.append(ui.field(en ? "API Key" : "\u5BC6\u94A5", keyInput), keyRow, keyStatusLine);
    const testSheet = ui.sheet({
      title: en ? "Audition & Mute" : "\u4E00\u952E\u8BD5\u542C\u4E0E\u9759\u97F3",
      desc: en ? "Verify active voice preset, speed, s3-pro-free header and ffplay." : "\u9A8C\u8BC1\u5F53\u524D\u9884\u8BBE\u3001\u8BED\u901F\u3001s3-pro-free \u8BF7\u6C42\u5934\u4E0E\u672C\u673A\u626C\u58F0\u5668\u3002"
    });
    const testInput = ui.input({
      value: en ? "Hello! Fish Audio streaming voice is ready." : "\u57FA\u64CD\u52FF\u516D\uFF0CFish Audio \u6781\u901F\u6D41\u5F0F\u8BED\u97F3\u5DF2\u7ECF\u5C31\u7EEA\u5566\u3002",
      onCommit: () => void handleTestSpeak()
    });
    const testRow = ui.rowbar();
    const testBtn = ui.button(en ? "Speak Now" : "\u4E00\u952E\u8BD5\u542C", {
      variant: "primary",
      onClick: () => void handleTestSpeak()
    });
    const hushBtn = ui.button(en ? "Mute Now" : "\u7ACB\u5373\u9759\u97F3", {
      onClick: () => void handleHush()
    });
    testRow.append(testBtn, hushBtn);
    testSheet.body.append(ui.field(en ? "Sample Line" : "\u8BD5\u542C\u53F0\u8BCD", testInput), testRow);
    root.append(statusSheet.el, keySheet.el, testSheet.el, msg);
    const render = (s) => {
      current = s;
      const activePreset = s.presets.find((p) => p.id === s.activePresetId);
      statGrid.replaceChildren(
        ui.stat({
          k: en ? "Pipeline" : "\u901A\u9053\u72B6\u6001",
          v: s.ready ? stateLabel(s.speaker.state, en) : en ? "Not Ready" : "\u672A\u5C31\u7EEA",
          accent: s.ready
        }),
        ui.stat({
          k: en ? "Model" : "\u6A21\u578B",
          v: s.model || "s3-pro-free"
        }),
        ui.stat({
          k: en ? "Active Preset" : "\u5F53\u524D\u97F3\u8272",
          v: activePreset?.name ?? (en ? "None" : "\u672A\u9009")
        }),
        ui.stat({
          k: en ? "First-Byte" : "\u9996\u5305\u5EF6\u8FDF",
          v: s.speaker.lastFirstByteMs !== null ? `${s.speaker.lastFirstByteMs} ms` : s.speaker.lastElapsedMs !== null ? `${s.speaker.lastElapsedMs} ms` : "\u2014"
        })
      );
      if (s.speaker.lastError) {
        envMsg.textContent = `${en ? "Last error: " : "\u6700\u8FD1\u9519\u8BEF\uFF1A"}${s.speaker.lastError}`;
        envMsg.classList.add("bad");
      } else if (!s.speaker.ffplayPath) {
        envMsg.textContent = en ? "ffplay not found \u2014 configure ffmpeg directory in Settings tab." : "\u672A\u68C0\u6D4B\u5230 ffplay\uFF0C\u8BF7\u5230\u914D\u7F6E\u5206\u7EC4\u91CC\u586B\u5199 ffmpeg \u76EE\u5F55\u6216\u52A0\u5165\u7CFB\u7EDF PATH\u3002";
        envMsg.classList.add("bad");
      } else {
        envMsg.textContent = `${en ? "Player: " : "\u64AD\u653E\u5668\uFF1A"}${s.speaker.ffplayPath} \xB7 ${en ? "Queue" : "\u6392\u961F"} ${s.speaker.queueDepth}`;
        envMsg.classList.remove("bad");
      }
      if (s.syncBubble) {
        syncBtn.textContent = en ? "Audio-Bubble Sync: ON (Switch to Turbo)" : "\u97F3\u753B\u540C\u6B65\uFF1A\u5DF2\u5F00\u542F\uFF08\u5207\u56DE\u6781\u901F\u62A2\u8DD1\uFF09";
        syncBtn.classList.add("primary");
        syncDesc.textContent = en ? "Bubble waits ~0.6-0.9s until voice starts playing so text and audio appear together." : "\u5148\u7B49\u9996\u5E27\u51FA\u58F0\u518D\u5F39\u6C14\u6CE1\uFF0C\u58F0\u753B\u9F50\u53D1\uFF08\u6587\u5B57\u591A\u7B49\u7EA6 0.6\u20130.9 \u79D2\uFF09\u3002";
      } else {
        syncBtn.textContent = en ? "Audio-Bubble Sync: OFF (Enable Sync)" : "\u97F3\u753B\u540C\u6B65\uFF1A\u5DF2\u5173\u95ED\uFF08\u70B9\u51FB\u5F00\u542F\u58F0\u753B\u9F50\u53D1\uFF09";
        syncBtn.classList.remove("primary");
        syncDesc.textContent = en ? "Bubble pops up immediately while Fish Audio streams right behind." : "\u6C14\u6CE1\u7ACB\u523B\u5F39\u51FA\uFF0CFish Audio \u8BED\u97F3\u540E\u53F0\u6781\u901F\u62A2\u8DD1\u3002";
      }
      if (s.keyError) {
        keyStatusLine.textContent = s.keyError;
        keyStatusLine.classList.add("bad");
      } else if (s.keySet) {
        keyStatusLine.textContent = `${en ? "Saved Key: " : "\u5F53\u524D\u5BC6\u94A5\uFF1A"}${s.keyMask}`;
        keyStatusLine.classList.remove("bad");
        keyInput.placeholder = en ? `Saved (${s.keyMask}) \u2014 paste new key to replace` : `\u5DF2\u4FDD\u5B58 (${s.keyMask})\uFF0C\u7C98\u8D34\u65B0\u5BC6\u94A5\u53EF\u8986\u76D6`;
      } else {
        keyStatusLine.textContent = en ? "No API Key saved yet." : "\u5C1A\u672A\u4FDD\u5B58 API Key\u3002";
        keyStatusLine.classList.remove("bad");
        keyInput.placeholder = en ? "Paste sk-fish-... API Key" : "\u7C98\u8D34 Fish Audio API Key (sk-fish-...)";
      }
      clearKeyBtn.disabled = !s.keySet;
      emotionTagsBtn.textContent = s.enableEmotionTags ? en ? "Emotion Tags: ON" : "\u60C5\u7EEA\u8BED\u6C14\u6807\u7B7E\uFF1A\u5DF2\u5F00\u542F" : en ? "Emotion Tags: OFF" : "\u60C5\u7EEA\u8BED\u6C14\u6807\u7B7E\uFF1A\u5DF2\u5173\u95ED";
      emotionTagsBtn.classList.toggle("primary", s.enableEmotionTags);
      emotionSwitchBtn.textContent = s.enableEmotionPresetSwitch ? en ? "Emotion Voice: ON" : "\u6309\u60C5\u7EEA\u5207\u58F0\u7EBF\uFF1A\u5DF2\u5F00\u542F" : en ? "Emotion Voice: OFF" : "\u6309\u60C5\u7EEA\u5207\u58F0\u7EBF\uFF1A\u5DF2\u5173\u95ED";
      emotionSwitchBtn.classList.toggle("primary", s.enableEmotionPresetSwitch);
    };
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      try {
        const res = await ctx.invoke("state");
        render(res);
      } catch (err) {
        if (!current) showMsg(errorText(err), true);
      } finally {
        refreshing = false;
      }
    };
    async function handleSaveKey() {
      const val = keyInput.value.trim();
      if (!val) {
        showMsg(en ? "Enter an API Key first." : "\u8BF7\u5148\u8F93\u5165 API Key\u3002", true);
        return;
      }
      const lock = ui.disable(saveKeyBtn, clearKeyBtn, keyInput);
      try {
        const next = await call("saveKey", [val]);
        if (next) {
          keyInput.value = "";
          render(next);
          showMsg(en ? "API Key saved securely." : "API Key \u5DF2\u52A0\u5BC6\u4FDD\u5B58\u3002");
          ui.toast(en ? "Key saved" : "\u5BC6\u94A5\u5DF2\u4FDD\u5B58", "ok");
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }
    async function handleClearKey() {
      const ok = await ui.confirm({
        title: en ? "Clear Fish Audio API Key?" : "\u6E05\u9664 Fish Audio API Key\uFF1F",
        body: en ? "Voice synthesis will pause until a new key is saved." : "\u6E05\u9664\u540E\u6D41\u5F0F\u8BED\u97F3\u4F1A\u6682\u505C\uFF0C\u76F4\u5230\u91CD\u65B0\u4FDD\u5B58\u5BC6\u94A5\u3002",
        danger: true
      });
      if (!ok) return;
      const lock = ui.disable(saveKeyBtn, clearKeyBtn);
      try {
        const next = await call("clearKey");
        if (next) {
          render(next);
          showMsg(en ? "API Key cleared." : "\u5BC6\u94A5\u5DF2\u6E05\u9664\u3002");
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }
    async function handleTestSpeak() {
      const line = testInput.value.trim();
      const lock = ui.disable(testBtn);
      showMsg(en ? "Synthesizing..." : "\u6B63\u5728\u5408\u6210\u8BD5\u542C\u2026");
      try {
        const res = await call("testSpeak", [line]);
        if (!res) return;
        render(res.state);
        if (res.ok) {
          const timing = res.firstByteMs !== void 0 ? en ? `TTFA ${res.firstByteMs} ms \xB7 total ${res.elapsedMs ?? 0} ms` : `\u9996\u5305 ${res.firstByteMs} ms \xB7 \u603B\u8017\u65F6 ${res.elapsedMs ?? 0} ms` : en ? `${res.elapsedMs ?? 0} ms` : `\u5408\u6210\u8017\u65F6 ${res.elapsedMs ?? 0} ms`;
          showMsg(en ? `Audition finished (${timing}).` : `\u8BD5\u542C\u5B8C\u6210\uFF08${timing}\uFF09\u3002`);
        } else {
          showMsg(res.error ?? (en ? "Audition failed." : "\u8BD5\u542C\u5931\u8D25\u3002"), true);
        }
      } finally {
        lock.dispose();
      }
    }
    async function handleHush() {
      const next = await call("hush");
      if (next) {
        render(next);
        showMsg(en ? "Playback muted and queue cleared." : "\u5DF2\u9759\u97F3\u5E76\u6E05\u7A7A\u5F85\u64AD\u961F\u5217\u3002");
      }
    }
    async function handleToggleEmotion(which) {
      if (!current) return;
      const patch = which === "tags" ? { enableEmotionTags: !current.enableEmotionTags } : { enableEmotionPresetSwitch: !current.enableEmotionPresetSwitch };
      try {
        const next = await call("setEmotionOptions", [patch]);
        if (!next) return;
        render(next);
        const text = which === "tags" ? next.enableEmotionTags ? en ? "Emotion tags ON" : "\u5DF2\u5F00\u542F\u60C5\u7EEA\u8BED\u6C14\u6807\u7B7E" : en ? "Emotion tags OFF" : "\u5DF2\u5173\u95ED\u60C5\u7EEA\u8BED\u6C14\u6807\u7B7E" : next.enableEmotionPresetSwitch ? en ? "Emotion-driven voice ON" : "\u5DF2\u5F00\u542F\u6309\u60C5\u7EEA\u5207\u58F0\u7EBF" : en ? "Emotion-driven voice OFF" : "\u5DF2\u5173\u95ED\u6309\u60C5\u7EEA\u5207\u58F0\u7EBF";
        showMsg(text);
        ui.toast(text, "ok");
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }
    async function handleToggleSync() {
      if (!current) return;
      const target = !current.syncBubble;
      const lock = ui.disable(syncBtn);
      try {
        const next = await call("setSyncBubble", [target]);
        if (next) {
          render(next);
          const toastText = next.syncBubble ? en ? "Audio-bubble sync ON" : "\u5DF2\u5F00\u542F\u97F3\u753B\u540C\u6B65" : en ? "Switched to Turbo mode" : "\u5DF2\u5207\u56DE\u6781\u901F\u62A2\u8DD1";
          showMsg(toastText);
          ui.toast(toastText, "ok");
          void ctx.refresh();
        }
      } finally {
        lock.dispose();
      }
    }
    void refresh();
    ctx.interval(() => void refresh(), 2500);
  }
};
var presetsPanel = {
  mount(ctx) {
    const { ui, root } = ctx;
    const en = ctx.language === "en";
    const msg = ui.msgline();
    let state = null;
    let editingId = "";
    const showMsg = (text, bad = false) => {
      msg.textContent = text;
      msg.classList.toggle("bad", bad);
    };
    const listSheet = ui.sheet({
      title: en ? "Configured Presets" : "\u97F3\u8272\u9884\u8BBE\u5217\u8868",
      desc: en ? "Switch active preset anytime or let the pet call fish_voice_switch." : "\u70B9\u300C\u4F7F\u7528\u300D\u7ACB\u5373\u8BBE\u4E3A\u5F53\u524D\u65E5\u5E38\u97F3\u8272\uFF0C\u6216\u7531\u732B\u5A18\u6309\u60C5\u7EEA\u8C03\u7528 fish_voice_switch \u81EA\u52A8\u5207\u6362\u3002"
    });
    const listWrap = ui.h("div", "fv-preset-list");
    listSheet.body.append(listWrap);
    const formSheet = ui.sheet({
      title: en ? "Add / Edit Preset" : "\u65B0\u589E / \u7F16\u8F91\u97F3\u8272\u9884\u8BBE",
      desc: en ? "Leave Preset ID blank to auto-generate one from timestamp." : "\u9884\u8BBE ID \u53EF\u7559\u7A7A\u81EA\u52A8\u751F\u6210\uFF1B\u4FEE\u6539\u5DF2\u6709 ID \u5C06\u8986\u76D6\u66F4\u65B0\u5BF9\u5E94\u9884\u8BBE\u3002"
    });
    const grid = ui.h("div", "fv-form-grid");
    const nameInput = ui.input({ placeholder: en ? "e.g. Story Mode" : "\u4F8B\u5982\uFF1A\u54C8\u6C14\u50B2\u5A07 / \u8BB2\u6545\u4E8B" });
    const idInput = ui.input({ cls: "mono", placeholder: en ? "Optional slug e.g. story" : "\u53EF\u9009\u82F1\u6587 ID\uFF0C\u5982 hiss / story" });
    const refInput = ui.input({ cls: "mono", placeholder: en ? "Fish Audio reference_id" : "Fish Audio \u6A21\u578B ID\uFF08reference_id\uFF09" });
    const speedInput = ui.input({ type: "number", value: "1.0", placeholder: "0.5 ~ 2.0" });
    const volumeInput = ui.input({ type: "number", value: "1.0", placeholder: "0.0 ~ 2.0" });
    const descInput = ui.input({ placeholder: en ? "When to use this voice" : "\u573A\u666F\u8BF4\u660E\uFF08\u5199\u7ED9\u732B\u5A18\u53C2\u8003\uFF0C\u5982\uFF1A\u5FAE\u5FEB\u50B2\u5A07\u8BED\u6C14\uFF09" });
    const triggerInput = ui.input({
      cls: "mono",
      placeholder: en ? "angry, pout, excited (comma separated)" : "angry, pout, \u751F\u6C14, \u54C8\u6C14\uFF08\u9017\u53F7\u5206\u9694\uFF09"
    });
    grid.append(
      ui.field(en ? "Name *" : "\u97F3\u8272\u540D\u79F0 *", nameInput),
      ui.field(en ? "Preset ID" : "\u9884\u8BBE ID", idInput),
      ui.field("reference_id *", refInput),
      ui.field(en ? "Speed (0.5-2.0)" : "\u8BED\u901F (0.5~2.0)", speedInput),
      ui.field(en ? "Volume (0-2.0)" : "\u97F3\u91CF (0~2.0)", volumeInput),
      ui.field(en ? "Description" : "\u573A\u666F\u8BF4\u660E", descInput),
      ui.field(en ? "Emotion triggers (optional)" : "\u89E6\u53D1\u60C5\u7EEA\u8BCD\uFF08\u53EF\u9009\uFF09", triggerInput)
    );
    const formRow = ui.rowbar();
    const saveBtn = ui.button(en ? "Save Preset" : "\u4FDD\u5B58\u9884\u8BBE", {
      variant: "primary",
      onClick: () => void handleSavePreset()
    });
    const resetBtn = ui.button(en ? "Reset Form" : "\u6E05\u7A7A\u8868\u5355", {
      onClick: () => clearForm()
    });
    formRow.append(saveBtn, resetBtn);
    formSheet.body.append(grid, formRow);
    root.append(listSheet.el, formSheet.el, msg);
    function clearForm() {
      editingId = "";
      idInput.value = "";
      idInput.disabled = false;
      nameInput.value = "";
      refInput.value = "";
      speedInput.value = "1.0";
      volumeInput.value = "1.0";
      descInput.value = "";
      triggerInput.value = "";
    }
    function fillForm(p) {
      editingId = p.id;
      idInput.value = p.id;
      idInput.disabled = true;
      nameInput.value = p.name;
      refInput.value = p.referenceId;
      speedInput.value = String(p.speed);
      volumeInput.value = String(p.volume);
      descInput.value = p.description ?? "";
      triggerInput.value = Array.isArray(p.emotionTriggers) ? p.emotionTriggers.join(", ") : "";
    }
    const renderList = (s) => {
      state = s;
      if (!s.presets.length) {
        listWrap.replaceChildren(ui.placeholder(en ? "No presets yet." : "\u6682\u65E0\u97F3\u8272\u9884\u8BBE\u3002"));
        return;
      }
      const cards = s.presets.map((p) => {
        const active = p.id === s.activePresetId;
        const card = ui.h("div", `fv-preset-card${active ? " is-active" : ""}`);
        const head = ui.h("div", "fv-preset-head");
        const title = ui.h("div", "fv-preset-title");
        title.append(
          ui.h("span", null, p.name),
          ui.pill(active ? en ? "Active" : "\u5F53\u524D\u4F7F\u7528" : p.id, active ? "on" : "plain")
        );
        const btns = ui.rowbar();
        if (!active) {
          btns.append(
            ui.button(en ? "Use" : "\u4F7F\u7528", {
              size: "sm",
              variant: "primary",
              onClick: () => void handleSelect(p.id)
            })
          );
        }
        btns.append(
          ui.button(en ? "Test" : "\u8BD5\u542C", {
            size: "sm",
            onClick: () => void handleTestPreset(p.id)
          }),
          ui.button(en ? "Edit" : "\u7F16\u8F91", {
            size: "sm",
            onClick: () => fillForm(p)
          }),
          ui.button(en ? "Delete" : "\u5220\u9664", {
            size: "sm",
            variant: "danger",
            onClick: () => void handleDelete(p.id, p.name)
          })
        );
        head.append(title, btns);
        const meta = ui.h("div", "fv-preset-meta");
        meta.append(
          ui.h("span", "fv-mono", `id: ${p.id}`),
          ui.h("span", "fv-mono", `ref: ${p.referenceId}`),
          ui.h("span", null, `${en ? "speed" : "\u8BED\u901F"}: ${p.speed}x`),
          ui.h("span", null, `${en ? "vol" : "\u97F3\u91CF"}: ${p.volume}x`)
        );
        card.append(head, meta);
        if (Array.isArray(p.emotionTriggers) && p.emotionTriggers.length > 0) {
          card.append(
            ui.h(
              "div",
              "fv-hint",
              `${en ? "Emotion triggers" : "\u89E6\u53D1\u60C5\u7EEA"}\uFF1A${p.emotionTriggers.join(", ")}`
            )
          );
        }
        if (p.description) {
          card.append(ui.h("div", "fv-hint", p.description));
        }
        return card;
      });
      listWrap.replaceChildren(...cards);
    };
    const load = async () => {
      try {
        const s = await ctx.invoke("state");
        renderList(s);
      } catch (err) {
        if (!state) showMsg(errorText(err), true);
      }
    };
    async function handleSelect(id) {
      try {
        const next = await ctx.invoke("selectPreset", [id]);
        renderList(next);
        showMsg(en ? `Switched to preset ${id}.` : `\u5DF2\u5207\u6362\u97F3\u8272\u9884\u8BBE\uFF1A${id}`);
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }
    async function handleTestPreset(id) {
      showMsg(en ? "Auditioning preset..." : "\u6B63\u5728\u8BD5\u542C\u8BE5\u97F3\u8272\u2026");
      try {
        const res = await ctx.invoke("testSpeak", [
          en ? "Testing this Fish Audio voice preset." : "\u5582\u5582\uFF0C\u8FD9\u662F\u97F3\u8272\u9884\u8BBE\u8BD5\u542C\u6D4B\u8BD5\u3002",
          id
        ]);
        renderList(res.state);
        if (res.ok) {
          const timing = res.firstByteMs !== void 0 ? en ? `TTFA ${res.firstByteMs} ms \xB7 total ${res.elapsedMs ?? 0} ms` : `\u9996\u5305 ${res.firstByteMs} ms \xB7 \u603B\u8017\u65F6 ${res.elapsedMs ?? 0} ms` : `${res.elapsedMs ?? 0} ms`;
          showMsg(en ? `Audition OK (${timing}).` : `\u8BD5\u542C\u6210\u529F\uFF08${timing}\uFF09\u3002`);
        } else {
          showMsg(res.error ?? "\u8BD5\u542C\u5931\u8D25", true);
        }
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }
    async function handleDelete(id, name) {
      const ok = await ui.confirm({
        title: en ? `Delete preset "${name}"?` : `\u5220\u9664\u97F3\u8272\u9884\u8BBE\u300C${name}\u300D\uFF1F`,
        danger: true
      });
      if (!ok) return;
      try {
        const next = await ctx.invoke("deletePreset", [id]);
        if (editingId === id) clearForm();
        renderList(next);
        showMsg(en ? `Deleted preset "${name}".` : `\u5DF2\u5220\u9664\u9884\u8BBE\u300C${name}\u300D\u3002`);
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      }
    }
    async function handleSavePreset() {
      const name = nameInput.value.trim();
      const referenceId = refInput.value.trim();
      if (!name || !referenceId) {
        showMsg(en ? "Name and reference_id are required." : "\u97F3\u8272\u540D\u79F0\u548C reference_id \u4E3A\u5FC5\u586B\u9879\u3002", true);
        return;
      }
      const lock = ui.disable(saveBtn);
      try {
        const next = await ctx.invoke("upsertPreset", [
          {
            id: editingId || idInput.value.trim(),
            name,
            referenceId,
            speed: Number(speedInput.value || "1"),
            volume: Number(volumeInput.value || "1"),
            description: descInput.value.trim(),
            emotionTriggers: triggerInput.value.trim()
          }
        ]);
        renderList(next);
        clearForm();
        showMsg(en ? `Preset "${name}" saved.` : `\u9884\u8BBE\u300C${name}\u300D\u5DF2\u4FDD\u5B58\u3002`);
        ui.toast(en ? "Preset saved" : "\u9884\u8BBE\u5DF2\u4FDD\u5B58", "ok");
        void ctx.refresh();
      } catch (err) {
        showMsg(errorText(err), true);
      } finally {
        lock.dispose();
      }
    }
    void load();
  }
};
var bundle = {
  panels: {
    control: controlPanel,
    presets: presetsPanel
  }
};
var client_default = bundle;
export {
  client_default as default
};
