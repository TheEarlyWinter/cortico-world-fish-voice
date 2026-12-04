/**
 * 从 World 定义重新生成 describe.json。
 *
 * 为什么不能直接 `node scripts/generate-describe.mjs` 了事：Node 拒绝剥离
 * node_modules 里的 TypeScript（ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），
 * 而 cortico 这个包就是以 .ts 源码发布的。所以先用 esbuild 把入口连同 SDK 打成
 * 一个临时 ESM 再 import。
 *
 * 临时文件刻意放在 dist/ 下：world.ts 用 `new URL('../ENV_PROMPT.md', import.meta.url)`
 * 定位提示词模板，只有从 dist/ 出发的 `..` 才落回包根目录。
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchDir = mkdtempSync(join(tmpdir(), 'fish-voice-describe-'));
const runnerPath = join(root, 'dist', '.describe-runner.mjs');

const entry = `
import { exportDescribe } from 'cortico/extensions/describe-export.ts';
import definition from './src/index.ts';
export const result = await exportDescribe('world', definition, {
  scratchDir: ${JSON.stringify(scratchDir)},
  packageDir: ${JSON.stringify(root)},
});
`;

try {
  await build({
    stdin: { contents: entry, resolveDir: root, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile: runnerPath,
    external: ['node:*'],
    logLevel: 'warning',
  });

  const mod = await import(`${pathToFileURL(runnerPath).href}?t=${Date.now()}`);
  const file = mod.result;

  if (!file) {
    console.error('exportDescribe 返回 null：World 定义里没有 describe 块。');
    process.exitCode = 1;
  } else {
    const target = join(root, 'describe.json');
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    console.log(`wrote ${target}`);
  }
} finally {
  if (existsSync(runnerPath)) rmSync(runnerPath, { force: true });
  rmSync(scratchDir, { recursive: true, force: true });
}
