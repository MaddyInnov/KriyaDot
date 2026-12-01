// SPDX-License-Identifier: Apache-2.0
// H7 mechanical layer contracts — suite-wired enforcement.
//
// The checker itself is scripts/check-layer-contracts.mjs at the repo
// root (plain Node, no deps). It is wired into CI HERE, the same way
// H1 wired skill-lint into this package's suite (test/skill-tiers
// .test.ts): CI's build-test job runs `npm test`, so a new layer
// violation fails the build with no workflow edit. agent-runtime is
// the home because it already hosts the H1 suite-wired lint and sits
// at the centre of the @mvp/* graph the contracts protect.
//
// Two layers of tests:
//   (a) the REAL tree must satisfy the contracts right now;
//   (b) fixture trees in temp dirs prove the checker actually catches
//       each rule — a planted undeclared import, a package importing
//       an app, an import cycle — and that the frozen-seam mechanism
//       works both ways: a live seam is tolerated, a seam whose
//       violation was fixed ERRORS as stale so the list self-cleans.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(PACKAGE_DIR, '..', '..');
const CHECKER = join(REPO_ROOT, 'scripts', 'check-layer-contracts.mjs');

function runChecker(root: string, extraArgs: string[] = []) {
  const run = spawnSync('node', [CHECKER, '--root', root, '--json', ...extraArgs], { encoding: 'utf8' });
  let parsed: any = null;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    // leave null; assertions below surface stderr/stdout
  }
  return { status: run.status, parsed, stdout: run.stdout, stderr: run.stderr };
}

/** Build a minimal fixture monorepo: workspaces + per-package source files. */
function makeFixture(spec: {
  packages: Record<string, { deps?: string[]; devDeps?: string[]; files: Record<string, string> }>;
  apps?: Record<string, { deps?: string[]; files: Record<string, string> }>;
  frozenSeams?: unknown[];
}): string {
  const root = mkdtempSync(join(tmpdir(), 'layer-contracts-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, workspaces: ['packages/*', 'apps/*'] }));
  const writeWs = (kind: 'packages' | 'apps', name: string, ws: { deps?: string[]; devDeps?: string[]; files: Record<string, string> }) => {
    const dir = join(root, kind, name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    const toObj = (list?: string[]) => Object.fromEntries((list ?? []).map((d) => [d, '*']));
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: `@mvp/${name}`, version: '0.1.0', private: true, dependencies: toObj(ws.deps), devDependencies: toObj(ws.devDeps) }),
    );
    for (const [rel, text] of Object.entries(ws.files)) {
      const file = join(dir, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  };
  for (const [name, ws] of Object.entries(spec.packages)) writeWs('packages', name, ws);
  for (const [name, ws] of Object.entries(spec.apps ?? {})) writeWs('apps', name, ws);
  if (spec.frozenSeams) {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'layer-contracts.frozen.json'), JSON.stringify({ seams: spec.frozenSeams }));
  }
  return root;
}

const CLEAN = {
  packages: {
    base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
    mid: { deps: ['@mvp/base'], files: { 'src/index.ts': "import { x } from '@mvp/base';\nexport const y = x;\n" } },
  },
  apps: {
    shell: { deps: ['@mvp/mid'], files: { 'src/main.ts': "import { y } from '@mvp/mid';\nconsole.log(y);\n" } },
  },
};

describe('layer contracts — real tree', () => {
  it('the monorepo satisfies its own layer contracts', () => {
    const { status, parsed, stdout, stderr } = runChecker(REPO_ROOT);
    expect(parsed, `checker did not emit JSON. stdout=${stdout} stderr=${stderr}`).not.toBeNull();
    expect(parsed.violations).toEqual([]);
    expect(parsed.staleSeams).toEqual([]);
    expect(status).toBe(0);
  }, 60_000);
});

describe('layer contracts — fixture trees', () => {
  it('a clean fixture passes', () => {
    const { status, parsed } = runChecker(makeFixture(CLEAN));
    expect(parsed.ok).toBe(true);
    expect(status).toBe(0);
  });

  it('a planted undeclared import fails, named with file:line', () => {
    const root = makeFixture({
      packages: {
        base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
        mid: { files: { 'src/index.ts': "import { x } from '@mvp/base';\nexport const y = x;\n" } },
      },
    });
    const { status, parsed } = runChecker(root);
    expect(status).toBe(1);
    expect(parsed.violations).toHaveLength(1);
    expect(parsed.violations[0].rule).toBe('undeclared-import');
    expect(parsed.violations[0].file).toBe('packages/mid/src/index.ts');
    expect(parsed.violations[0].line).toBe(1);
  });

  it('a package importing an app fails (R3)', () => {
    const root = makeFixture({
      packages: {
        mid: { deps: ['@mvp/shell'], files: { 'src/index.ts': "import { y } from '@mvp/shell';\nexport const z = y;\n" } },
      },
      apps: { shell: { files: { 'src/main.ts': 'export const y = 1;\n' } } },
    });
    const { status, parsed } = runChecker(root);
    expect(status).toBe(1);
    expect(parsed.violations.some((v: any) => v.rule === 'package-imports-app')).toBe(true);
  });

  it('an import cycle among packages fails (R4)', () => {
    const root = makeFixture({
      packages: {
        a: { deps: ['@mvp/b'], files: { 'src/index.ts': "import { b } from '@mvp/b';\nexport const a = b;\n" } },
        b: { deps: ['@mvp/a'], files: { 'src/index.ts': "import { a } from '@mvp/a';\nexport const b = a;\n" } },
      },
    });
    const { status, parsed } = runChecker(root);
    expect(status).toBe(1);
    expect(parsed.violations.some((v: any) => v.rule === 'import-cycle')).toBe(true);
  });

  it('an import named only in a header comment is prose, not a violation', () => {
    const root = makeFixture({
      packages: {
        base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
        mid: {
          files: {
            'src/index.ts': "// Example: import { x } from '@mvp/base';\n/* import { x } from '@mvp/base'; */\nexport const y = 1;\n",
          },
        },
      },
    });
    const { status, parsed } = runChecker(root);
    expect(parsed.ok).toBe(true);
    expect(status).toBe(0);
  });

  it('a live frozen seam is tolerated and reported as frozen', () => {
    const root = makeFixture({
      packages: {
        base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
        mid: { files: { 'src/index.ts': "import { x } from '@mvp/base';\nexport const y = x;\n" } },
      },
      frozenSeams: [
        { importer: '@mvp/mid', imported: '@mvp/base', rule: 'undeclared-import', file: 'packages/mid/src/index.ts', reason: 'fixture seam' },
      ],
    });
    const { status, parsed } = runChecker(root);
    expect(status).toBe(0);
    expect(parsed.frozen).toHaveLength(1);
    expect(parsed.violations).toEqual([]);
  });

  it('a frozen seam whose violation was fixed errors as STALE (self-cleaning)', () => {
    const root = makeFixture({
      ...CLEAN,
      frozenSeams: [
        { importer: '@mvp/mid', imported: '@mvp/base', rule: 'undeclared-import', file: 'packages/mid/src/index.ts', reason: 'already fixed' },
      ],
    });
    const { status, parsed } = runChecker(root);
    expect(status).toBe(1);
    expect(parsed.staleSeams).toHaveLength(1);
    expect(parsed.violations).toEqual([]);
  });

  it('a test file may use a devDependency, a source file may not', () => {
    const root = makeFixture({
      packages: {
        base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
        mid: {
          devDeps: ['@mvp/base'],
          files: {
            'src/index.ts': 'export const y = 1;\n',
            'test/uses-base.test.ts': "import { x } from '@mvp/base';\nexport const t = x;\n",
          },
        },
      },
    });
    const okRun = runChecker(root);
    expect(okRun.parsed.ok).toBe(true);

    const badRoot = makeFixture({
      packages: {
        base: { files: { 'src/index.ts': 'export const x = 1;\n' } },
        mid: {
          devDeps: ['@mvp/base'],
          files: { 'src/index.ts': "import { x } from '@mvp/base';\nexport const y = x;\n" },
        },
      },
    });
    const badRun = runChecker(badRoot);
    expect(badRun.status).toBe(1);
    expect(badRun.parsed.violations[0].rule).toBe('undeclared-import');
  });
});
