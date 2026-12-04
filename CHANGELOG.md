# Changelog

本项目从 0.2.0 起按 Coopanion 扩展市场规范维护版本说明：市场会抽取对应 `## <version>` 段落作为更新日志。

## 0.2.0

- 语音语气与声线双重联动：台词里的 `【表情】` / `<动作>` 自动转成 Fish Audio 内联情绪标签；命中预设触发词时，仅当前分句临时切换到对应声线，不改写日常音色。
- `src/emotion.ts` 提供可读的舞台词表与路由函数，情绪标签只取单个主情绪，避免单句堆叠冲突语气。
- 流式切块器升级为 `pushTagged` / `flushTagged`：舞台词元按出现位置归属到具体分句，句尾孤立标签不会挂到前一句，也不会产生空包。
- WebUI 新增「情绪语气标签」与「按情绪切声线」两个独立开关，音色预设支持填写触发词。
- 跨平台：`ffplay` 探测改为基于 `os.homedir()` 的动态候选路径，支持 Windows / macOS / Linux，不再绑定任何本机绝对路径。
- 构建与校验：`cortico` 作为 devDependency 从 npm 解析，`tsconfig.json` 与 `vitest.config.ts` 不再引用本机 SDK 目录。
- 新增 `pnpm run describe`（从定义重新生成 `describe.json`）与 `pnpm run check:publish`（构建 + 自描述 + 类型 + 测试全量门禁）。
- 市场合规：补充 `assets/icon.svg`、官方词表 tags、`files` 白名单与完整 `cortico` 声明块。

## 0.1.0

- 初版流水线：订阅 `pet_say` / `pet_ask` 输出流，按句切块抢跑合成，通过 `ffplay` 内存管道直出，不落临时文件。
- 混合双流水线：首句走真 HTTP 流式，后续句子在上一句播完前完成内存预取，句间零等待。
- Fish Audio API Key 使用 AES-256-GCM 加密保存，密钥不进 `config.json`。
- 音画同步模式：`fish_speak` 阻塞到首帧音频再放行气泡，并附带台词偏离审计。
