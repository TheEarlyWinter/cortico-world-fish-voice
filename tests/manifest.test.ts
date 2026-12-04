import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { changelogHasVersion } from 'cortico/extensions/author-guide.ts';
import { checkDescribe } from 'cortico/extensions/describe-export.ts';
import { dryMountWorld } from 'cortico/extensions/dry-mount.ts';
import { parseExtensionManifest, type ExtensionPackageJson } from 'cortico/extensions/manifest.ts';
import type { WorldDefinition, WorldSection } from 'cortico/world.ts';
import { FISH_VOICE } from '../src/index.ts';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs: string[] = [];

function makeScratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fish-voice-manifest-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** 递归读出一棵目录下所有文本文件的内容，用于隐私扫描。 */
function readTree(dir: string, acc: Array<{ file: string; text: string }> = []): Array<{ file: string; text: string }> {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      readTree(full, acc);
      continue;
    }
    acc.push({ file: full, text: readFileSync(full, 'utf8') });
  }
  return acc;
}

/**
 * 隐私扫描：发布前不得出现本机用户名或个人绝对路径。
 * 正则由片段拼出来，避免这个文件自己命中自己。
 */
const FORBIDDEN_PATTERN = new RegExp(
  [`WI${'T_User'}`, ['AppData', 'Local', 'Programs', 'Coopanion'].join('[\\\\/]')].join('|'),
  'i',
);

const asWorldDef = FISH_VOICE as unknown as WorldDefinition<WorldSection>;

describe('Module 4: Cortico official extension manifest & artifact checks', () => {
  it('passes parseExtensionManifest with zero warnings and required artifacts present', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as ExtensionPackageJson;

    for (const language of ['zh', 'en'] as const) {
      const result = parseExtensionManifest(pkg, language);
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.reasons.join('; '));
      expect(result.warnings).toEqual([]);
      expect(result.manifest.kind).toBe('world');
      expect(result.manifest.api).toBe(6);
    }

    for (const rel of [
      'dist/webui.js',
      'dist/webui.css',
      'describe.json',
      'ENV_PROMPT.md',
      'README.md',
      'CHANGELOG.md',
      'LICENSE',
      'assets/icon.svg',
    ]) {
      expect(existsSync(join(root, rel))).toBe(true);
    }
  });

  it('constructs under dryMountWorld with no failures and no warnings', async () => {
    const report = await dryMountWorld(asWorldDef, {
      scratchDir: makeScratch(),
      packageDir: root,
      hasWebUiClient: true,
    });

    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('keeps describe.json identical to what the definition exports', async () => {
    const report = await checkDescribe('world', FISH_VOICE, 'describe.json', {
      scratchDir: makeScratch(),
      packageDir: root,
    });

    expect(report.failures).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it('declares the current version in CHANGELOG.md', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as ExtensionPackageJson;
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(changelogHasVersion(changelog, String(pkg.version))).toBe(true);
  });

  it('ships no machine-specific absolute paths or usernames', () => {
    const targets = [
      ...readTree(join(root, 'src')),
      ...readTree(join(root, 'tests')),
      ...readTree(join(root, 'assets')),
      { file: join(root, 'tsconfig.json'), text: readFileSync(join(root, 'tsconfig.json'), 'utf8') },
      { file: join(root, 'tsconfig.web.json'), text: readFileSync(join(root, 'tsconfig.web.json'), 'utf8') },
      { file: join(root, 'vitest.config.ts'), text: readFileSync(join(root, 'vitest.config.ts'), 'utf8') },
      { file: join(root, 'README.md'), text: readFileSync(join(root, 'README.md'), 'utf8') },
      { file: join(root, 'package.json'), text: readFileSync(join(root, 'package.json'), 'utf8') },
    ];

    const offenders = targets
      .filter((entry) => FORBIDDEN_PATTERN.test(entry.text))
      .map((entry) => entry.file);

    expect(offenders).toEqual([]);
  });
});
