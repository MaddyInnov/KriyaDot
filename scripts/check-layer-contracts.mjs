// SPDX-License-Identifier: Apache-2.0
/**
 * Mechanical layer contracts for the KriyaDot monorepo (H7, Hachi parity).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0): their import-linter
 * layer contracts freeze pre-existing inversions as commented seams that
 * ERROR when the seam disappears, so the allowlist self-cleans instead of
 * silently growing. This checker re-implements that idea for a TypeScript
 * npm-workspaces monorepo, in plain Node with no new dependencies.
 *
 * THE CONTRACT (derived, not invented — from the workspaces themselves):
 *   The root package.json `workspaces` globs name the workspace set, and
 *   each workspace's own package.json declares the @mvp/* packages it may
 *   use. The root `build` script's order encodes the same direction
 *   (libraries first, apps last). From those two sources:
 *
 *   R1 undeclared-import      A non-test source file may import only the
 *                             @mvp/* packages listed in its workspace's
 *                             `dependencies` / `peerDependencies`.
 *   R2 undeclared-import-test A test file (*.test.*, *.spec.*, or under a
 *                             test/ or tests/ directory) may additionally
 *                             use `devDependencies` — nothing more.
 *   R3 package-imports-app    A package (packages/*) must NEVER import an
 *                             app (apps/*), and must never declare one.
 *                             Apps may import packages; that is the point
 *                             of the layering.
 *   R4 import-cycle           The @mvp/* import graph (non-test sources)
 *                             must be acyclic — a cycle makes the root
 *                             build order unsatisfiable.
 *   R5 unknown-workspace      An @mvp/* specifier must name a real
 *                             workspace in this repo.
 *   Self-imports (a workspace importing its own name) are allowed: Node
 *   self-referencing is a legitimate pattern and declares nothing new.
 *
 * SCAN SURFACE: every .ts/.tsx/.js/.jsx/.mjs file inside each workspace,
 * excluding node_modules/, dist/, .next/, out/ and src-tauri/ (build
 * output and the Tauri shell are not contract surface). Tests ARE
 * scanned, under the looser R2 rule — a test that reaches for an
 * undeclared package is the same drift, one step removed. Comments are
 * stripped before scanning, because this codebase documents example
 * imports in header comments and those are prose, not imports. A small
 * lexer (lexSource) blanks comments and records string/template spans,
 * and a match whose keyword sits inside a string span is dropped —
 * that case is real, not theoretical: this checker's own fixture tests
 * build source files as string literals containing import statements.
 * Known heuristic limits, accepted deliberately: template literals are
 * treated as opaque (an import inside a ${} interpolation would be
 * missed), regex literals are not lexed specially, and the specifier
 * pattern may not cross a quote or semicolon. The frozen-seam
 * mechanism below is the escape hatch if a false positive ever lands.
 *
 * FROZEN SEAMS (the self-cleaning allowlist): scripts/
 * layer-contracts.frozen.json lists known violations as
 * { importer, imported, rule, file, reason }. A violation that matches a
 * seam is reported as FROZEN, not failed. A seam that matches NO current
 * violation is STALE and fails the check — fix the seam away and you
 * must delete its entry in the same change, so the list can only shrink
 * honestly. Adding a seam is a deliberate edit to that file; there is no
 * flag, env var or comment that creates one implicitly.
 *
 * Usage:
 *   node scripts/check-layer-contracts.mjs [--root <dir>] [--json]
 *                                          [--frozen <file>]
 * Exit code 0 = contract holds (frozen seams aside), 1 = violations or
 * stale seams, 2 = the checker itself could not run.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.next', 'out', 'src-tauri', '.git']);

// Import specifiers for @mvp/* in every static/dynamic form TS uses.
// The [^'";] body may span newlines (multi-line import lists) but may
// not cross a quote or a statement boundary.
const SPECIFIER_PATTERNS = [
  /\bimport\s+(?:[^'";]*?\bfrom\s+)?['"](@mvp\/[^'"]+)['"]/g,
  /\bexport\s+[^'";]*?\bfrom\s+['"](@mvp\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](@mvp\/[^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](@mvp\/[^'"]+)['"]\s*\)/g,
];

/**
 * Minimal lexer: returns the source with every comment blanked to
 * spaces (newlines and offsets preserved) plus the spans of every
 * string/template literal. Not a parser — just enough to keep prose
 * (comments) and data (string contents) from impersonating imports.
 * Template literals are opaque spans; ${} interpolations are not lexed.
 */
export function lexSource(text) {
  const chars = text.split('');
  const stringSpans = [];
  let i = 0;
  while (i < chars.length) {
    const c = chars[i];
    const next = chars[i + 1];
    if (c === '/' && next === '/') {
      while (i < chars.length && chars[i] !== '\n') chars[i++] = ' ';
    } else if (c === '/' && next === '*') {
      while (i < chars.length && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      if (i < chars.length) { chars[i] = ' '; chars[i + 1] = ' '; i += 2; }
    } else if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      const start = i;
      i += 1;
      while (i < chars.length && chars[i] !== quote) {
        if (chars[i] === '\\') i += 1; // skip the escaped char
        i += 1;
      }
      i += 1; // closing quote (or EOF)
      stringSpans.push([start, i]);
    } else {
      i += 1;
    }
  }
  return { code: chars.join(''), stringSpans };
}

/** Every @mvp/* specifier in a file, with 1-based line numbers. */
export function findSpecifiers(text) {
  const { code, stringSpans } = lexSource(text);
  const inString = (idx) => stringSpans.some(([s, e]) => idx >= s && idx < e);
  const found = [];
  for (const pattern of SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(code)) !== null) {
      if (inString(m.index)) continue; // import-looking text inside a string literal
      const line = code.slice(0, m.index).split('\n').length;
      found.push({ specifier: m[1], line });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** '@mvp/agent-runtime/dist/x.js' -> '@mvp/agent-runtime' */
export function packageOf(specifier) {
  return specifier.split('/').slice(0, 2).join('/');
}

function isTestFile(relPath) {
  const parts = relPath.split('/');
  return (
    /\.(test|spec)\.[^.]+$/.test(relPath) ||
    parts.includes('test') ||
    parts.includes('tests') ||
    parts.includes('__tests__')
  );
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      const dot = entry.name.lastIndexOf('.');
      if (dot > 0 && SOURCE_EXTS.has(entry.name.slice(dot))) out.push(join(dir, entry.name));
    }
  }
  return out;
}

/** Discover workspaces from the root package.json `workspaces` globs. */
export function discoverWorkspaces(root) {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const globs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages ?? [];
  const workspaces = [];
  for (const globPattern of globs) {
    const base = globPattern.replace(/\/\*$/, '');
    const baseDir = join(root, base);
    if (!existsSync(baseDir)) continue;
    for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(baseDir, entry.name);
      const pkgPath = join(dir, 'package.json');
      if (!existsSync(pkgPath)) continue; // e.g. apps/macos-bridge (Swift, no package.json)
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (!pkg.name?.startsWith('@mvp/')) continue;
      const layer = base.startsWith('apps') ? 'app' : 'package';
      const mvpDeps = (obj) => new Set(Object.keys(obj ?? {}).filter((k) => k.startsWith('@mvp/')));
      workspaces.push({
        name: pkg.name,
        dir,
        relDir: relative(root, dir).split(sep).join('/'),
        layer,
        runtimeDeps: new Set([...mvpDeps(pkg.dependencies), ...mvpDeps(pkg.peerDependencies)]),
        allDeps: new Set([...mvpDeps(pkg.dependencies), ...mvpDeps(pkg.peerDependencies), ...mvpDeps(pkg.devDependencies)]),
      });
    }
  }
  return workspaces;
}

/** Find one cycle in the directed graph, or null. Returns the cycle path. */
export function findCycle(edges) {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...edges.keys()].map((k) => [k, WHITE]));
  const stack = [];
  let cycle = null;
  const visit = (node) => {
    if (cycle) return;
    color.set(node, GRAY);
    stack.push(node);
    for (const next of [...(edges.get(node) ?? [])].sort()) {
      if (cycle) return;
      if (color.get(next) === GRAY) {
        cycle = [...stack.slice(stack.indexOf(next)), next];
        return;
      }
      if (color.get(next) === WHITE) visit(next);
    }
    stack.pop();
    color.set(node, BLACK);
  };
  for (const node of [...edges.keys()].sort()) {
    if (color.get(node) === WHITE) visit(node);
    if (cycle) break;
  }
  return cycle;
}

/**
 * Run the contract check over a repo root.
 * Returns { ok, violations, frozen, staleSeams, stats } where violations
 * are the UNFROZEN failures and frozen are violations matched by a seam.
 */
export function checkLayerContracts(root, frozenSeams = []) {
  const workspaces = discoverWorkspaces(root);
  const byName = new Map(workspaces.map((w) => [w.name, w]));
  const violations = [];
  const edges = new Map(workspaces.map((w) => [w.name, new Set()]));
  let filesScanned = 0;
  let specifiersSeen = 0;

  for (const ws of workspaces) {
    // R3 at the manifest level: a package must not even DECLARE an app.
    for (const dep of ws.allDeps) {
      const target = byName.get(dep);
      if (ws.layer === 'package' && target?.layer === 'app') {
        violations.push({
          rule: 'package-imports-app', importer: ws.name, imported: dep,
          file: `${ws.relDir}/package.json`, line: 0,
          detail: `${ws.name} (package) declares ${dep} (app) as a dependency`,
        });
      }
    }
    for (const file of walk(ws.dir)) {
      filesScanned += 1;
      const relFile = relative(root, file).split(sep).join('/');
      const relInWs = relative(ws.dir, file).split(sep).join('/');
      const test = isTestFile(relInWs);
      const text = readFileSync(file, 'utf8');
      for (const { specifier, line } of findSpecifiers(text)) {
        specifiersSeen += 1;
        const target = packageOf(specifier);
        if (target === ws.name) continue; // self-import: allowed, see header
        if (!test) edges.get(ws.name)?.add(target);
        const targetWs = byName.get(target);
        if (!targetWs) {
          violations.push({
            rule: 'unknown-workspace', importer: ws.name, imported: target,
            file: relFile, line,
            detail: `'${specifier}' does not name a workspace in this repo`,
          });
        } else if (ws.layer === 'package' && targetWs.layer === 'app') {
          violations.push({
            rule: 'package-imports-app', importer: ws.name, imported: target,
            file: relFile, line,
            detail: `package ${ws.name} imports app ${target} — packages must never import apps`,
          });
        } else if (test && !ws.allDeps.has(target)) {
          violations.push({
            rule: 'undeclared-import-test', importer: ws.name, imported: target,
            file: relFile, line,
            detail: `test in ${ws.name} imports '${specifier}' but ${target} is not declared in its package.json (dependencies, peerDependencies or devDependencies)`,
          });
        } else if (!test && !ws.runtimeDeps.has(target)) {
          violations.push({
            rule: 'undeclared-import', importer: ws.name, imported: target,
            file: relFile, line,
            detail: `${ws.name} imports '${specifier}' but ${target} is not declared in its package.json (dependencies or peerDependencies) — declare it, or remove the import`,
          });
        }
      }
    }
  }

  const cycle = findCycle(edges);
  if (cycle) {
    violations.push({
      rule: 'import-cycle', importer: cycle[0], imported: cycle[1],
      file: '(import graph)', line: 0,
      detail: `import cycle among @mvp/* packages: ${cycle.join(' -> ')} — the root build order cannot satisfy a cycle`,
    });
  }

  // Frozen seams: match on importer + imported + rule + file (line may
  // drift as files are edited; the seam names the site, not the line).
  const seamKey = (s) => `${s.importer}|${s.imported}|${s.rule}|${s.file}`;
  const seamByKey = new Map(frozenSeams.map((s) => [seamKey(s), s]));
  const matchedSeams = new Set();
  const frozen = [];
  const unfrozen = [];
  for (const v of violations) {
    const seam = seamByKey.get(seamKey(v));
    if (seam) {
      matchedSeams.add(seamKey(v));
      frozen.push({ ...v, reason: seam.reason ?? '' });
    } else {
      unfrozen.push(v);
    }
  }
  const staleSeams = frozenSeams.filter((s) => !matchedSeams.has(seamKey(s)));

  return {
    ok: unfrozen.length === 0 && staleSeams.length === 0,
    violations: unfrozen,
    frozen,
    staleSeams,
    stats: { workspaces: workspaces.length, filesScanned, specifiersSeen },
  };
}

export function loadFrozenSeams(root, explicitPath) {
  const path = explicitPath ?? join(root, 'scripts', 'layer-contracts.frozen.json');
  if (!existsSync(path)) return { seams: [], path };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const seams = Array.isArray(parsed) ? parsed : parsed.seams ?? [];
  return { seams, path };
}

function main(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) args.set(argv[i], argv[i + 1]?.startsWith('--') ? true : argv[++i] ?? true);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(args.get('--root') ?? join(here, '..'));
  const asJson = args.has('--json');
  let seams;
  try {
    ({ seams } = loadFrozenSeams(root, args.get('--frozen')));
  } catch (err) {
    console.error(`check-layer-contracts: could not load frozen seams: ${err.message}`);
    return 2;
  }
  let result;
  try {
    result = checkLayerContracts(root, seams);
  } catch (err) {
    console.error(`check-layer-contracts: ${err.message}`);
    return 2;
  }
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `layer-contracts: ${result.stats.workspaces} workspaces, ${result.stats.filesScanned} files, ` +
      `${result.stats.specifiersSeen} @mvp/* specifiers`,
    );
    for (const v of result.violations) {
      console.log(`VIOLATION [${v.rule}] ${v.file}:${v.line} — ${v.detail}`);
    }
    for (const v of result.frozen) {
      console.log(`FROZEN [${v.rule}] ${v.file}:${v.line} — known seam: ${v.reason}`);
    }
    for (const s of result.staleSeams) {
      console.log(
        `STALE SEAM [${s.rule}] ${s.file} — frozen seam for ${s.importer} -> ${s.imported} no longer matches ` +
        `any violation. The seam was fixed; delete its entry from scripts/layer-contracts.frozen.json.`,
      );
    }
    console.log(
      result.ok
        ? `layer-contracts: PASS (${result.frozen.length} frozen seam(s), 0 violations)`
        : `layer-contracts: FAIL (${result.violations.length} violation(s), ${result.staleSeams.length} stale seam(s))`,
    );
  }
  return result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
