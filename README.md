# cortico-world-fish-voice

Fish Audio 极速流式语音 World，为 Cortico / Coopanion 桌宠提供低延迟、可打断、音画同步的中文说话能力。

MIT · Cortico World API v6 · Node >= 22 · Windows / macOS / Linux

## 它解决什么问题

桌宠说话时，最破坏体验的是三件事：声音出来得慢、气泡和声音对不上、AI 的语气和表情不搭。

这个 World 直接订阅桌宠的说话输出流，在模型还在吐字的时候就开始合成，首句不必等整段说完；需要声画齐发时用一个阻塞闸门把气泡压到首帧音频之后；台词里的 `【表情】` 会自动变成语音情绪，命中配置时还会临时换一条更贴合的声线。

## 核心能力

| 能力 | 说明 |
|---|---|
| 真 HTTP 流式 | 首句边收字节边喂播放器，不整段缓冲 |
| 混合双流水线 | 首句走流式抢跑，后续句子在上一句播完前完成内存预取，句间零等待 |
| 句级抢跑 | 按标点切成短句逐句合成，长句不等说完就开始出声 |
| TLS 预热 | 空闲时提前建连，省掉每次首包的握手开销 |
| 音画同步 | `fish_speak` 阻塞到首帧音频再放行气泡，配合台词偏离审计防止念的和显示的不一致 |
| 情绪与声线联动 | `【smile】` → `[happy]` 内联标签；命中预设触发词时仅当前分句换声线 |
| 可打断 | 静音、新台词、气泡消失都立刻强杀播放进程 |
| 密钥加密 | AES-256-GCM 存 `secrets/api-key.bin`，不进 `config.json`，日志里自动脱敏 |

## 流水线

```
pet_say 输出流
   │  按句切块（舞台标签不计入字数，标签不会把短句顶出去）
   ▼
SentenceChunker ──► 情绪路由 ──► Fish Audio HTTP 流
   每块最多 1 个主情绪标签           │
   命中触发词则临时换预设            ├─► 首句：流式字节直喂 ffplay
                                     └─► 后续：上一句播完前已预取进内存
```

## 安装

### 从 GitHub 源码安装（推荐）

```powershell
cd "$env:LOCALAPPDATA\Programs\Coopanion\data\extensions"
git clone https://github.com/TheEarlyWinter/cortico-world-fish-voice.git
pnpm add -w "link:./cortico-world-fish-voice" --store-dir "$env:LOCALAPPDATA\Programs\Coopanion\data\pnpm\store\v11"
```

装完**重启 Coopanion 进程**才生效。卸载：

```powershell
cd "$env:LOCALAPPDATA\Programs\Coopanion\data\extensions"
pnpm remove cortico-world-fish-voice
```

### 开发调试

```powershell
git clone https://github.com/TheEarlyWinter/cortico-world-fish-voice.git
cd cortico-world-fish-voice
pnpm install
pnpm run check:publish
```

改完源码仍需重启 Coopanion；`link:` 安装不会热更。

## 前置依赖

1. **Fish Audio API Key**：在 [fish.audio](https://fish.audio) 注册后获取，粘贴到本 World 的设置面板，加密保存。
2. **ffplay**（ffmpeg 自带）：
   - Windows：`winget install Gyan.FFmpeg`
   - macOS：`brew install ffmpeg`
   - Linux：`apt install ffmpeg`

   装在非常规位置时，把所在目录填到配置项「ffmpeg 目录」，或确保它在 `PATH` 里。

## 配置

设置页分「服务」与「流式切块与本机播放」两组。

| 配置项 | 默认 | 说明 |
|---|---|---|
| 启用 | 关 | 由 Coopanion 的装配层决定是否加载 |
| 模型 | `s3-pro-free` | 免费档；`low` 延迟会被自动降级为 `balanced` |
| MP3 码率 | 64 kbps | 首包最快；128 / 192 更清晰但更慢 |
| 音画同步模式 | 关 | 开启后气泡等首帧音频再出现 |
| 情绪语气标签 | 开 | `【表情】` → Fish Audio 内联 `[emotion]` |
| 按情绪切声线 | 开 | 命中预设触发词时仅本句临时换声线 |
| 最小 / 最大切块字数 | 6 / 45 | 短句合并、长句在逗号处提前切 |
| API 地址 | `https://api.fish.audio/v1` | 自建代理时改这里 |

音色预设支持多套，每套可填 `reference_id`、语速、音量，以及**触发情绪词**（如 `angry, pout, 生气, 哈气`），命中时该句改用这套声线。

## 工具

| 工具 | 说明 |
|---|---|
| `fish_voice_switch` | 列出或切换音色预设、临时调速、立即静音 |
| `fish_speak` | 仅在音画同步模式下，于 `pet_say` 前调用，等首帧音频放行气泡 |

## 关于「一字不差」

音画同步模式下，`fish_speak` 的文本要求与紧随其后的 `pet_say` 完全一致。这不是偷懒：气泡出现在 `pet_say` 执行时，要让声音先于气泡，声音工具就必须排在它前面，而排在前面的工具按框架的调度顺序拿不到后面工具的参数。文本只能由模型写两遍，所以用偏离审计兜底，真的改词了会推一条纠偏事件。

## 开发门禁

```powershell
pnpm run build          # 打包 WebUI
pnpm run describe       # 从定义重新生成 describe.json
pnpm run typecheck      # 服务端 + 浏览器两套
pnpm test               # 全量单测
pnpm run check:publish  # 以上四项一次跑完
```

`describe.json` 由 `pnpm run describe` 从 `WorldDefinition` 导出，与 `check:extension` 重新算出来的内容逐字一致；`tests/manifest.test.ts` 里用 `checkDescribe` 守住这条一致性，改了 `tools.ts` 或 `ENV_PROMPT.md` 忘了更新就会红。

## 排错

**没有声音，面板显示「未检测到 ffplay」**
把 ffmpeg 的 `bin` 目录填进配置，或确认 `ffplay -version` 能在终端直接跑。

**首包很慢**
确认码率是 64 kbps、延迟模式是 `balanced`；`s3-pro-free` 不支持 `low`。

**音色念出来不对 / 标签被当成字念了**
情绪标签只由代码注入，不要在台词里手写 `[angry]`。

**句间有停顿**
调小「句间停顿」（`pauseMs`）；确认后续句子走了预取路径而不是每句都重新建连。

## English

A low-latency Fish Audio streaming TTS World for Cortico / Coopanion desktop pets. It taps the pet's `pet_say` output, chunks it by sentence while the model is still generating, streams the first chunk straight into `ffplay`, and prefetches the rest in memory so there is no gap between sentences. An optional audio-bubble sync mode holds the bubble until the first audio frame is playing. Stage markers like `【smile】` are mapped to Fish Audio inline emotion tags, and can temporarily route a single sentence to another voice preset. The API key is stored with AES‑256‑GCM and never written to `config.json`.

Install from source with `pnpm add -w "link:<repo>"` inside the Coopanion extensions directory, then restart Coopanion. Run `pnpm run check:publish` before pushing anything.

## License

MIT
