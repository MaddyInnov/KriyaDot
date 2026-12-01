// SPDX-License-Identifier: Apache-2.0
/**
 * One-command preflight gate (H7, Hachi parity).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0): their
 * scripts/preflight.py runs every local gate in CI's order behind a
 * single command, so "did you run preflight?" replaces "did you run
 * each check?". This is the KriyaDot equivalent for the npm monorepo.
 *
 * Stages, in CI's order (mirrors .github/workflows/ci.yml build-test
 * job, with the repo-level lints that CI reaches through the suites
 * promoted to explicit early stages so they fail in seconds, not
 * after a full build):
 *   1. layer-contracts  node scripts/check-layer-contracts.mjs
 *   2. build            npm run build            (root build order)
 *   3. test             npm test                 (all workspaces)
 *   4. skill-lint       packages/agent-runtime/scripts/skill-lint.mjs
 *                       (H1; needs agent-runtime's dist, hence after
 *                       build. The same lint also runs inside the
 *                       agent-runtime suite, so stage 3 covers it —
 *                       it is repeated here as a named gate because
 *                       preflight is the human-facing checklist.)
 *   5. eval-replay      H6's eval replay gate, IF its script exists.
 *                       H6 lands in the same wave as H7; until its
 *                       script is present this stage reports SKIPPED
 *                       and does not fail the run. Candidate paths are
 *                       probed in order (see EVAL_REPLAY_CANDIDATES).
 *                       Once H6 lands a script at one of those paths
 *                       it joins the gate with no edit here.
 *
 * Behaviour: fail-fast — the first failing stage stops the run, is
 * named in the summary, and its exit code is propagated. A per-stage
 * PASS/FAIL/SKIPPED summary with durations is printed at the end
 * (and after a failure, for the stages that ran).
 *
 * DURATION, honestly: the full gate runs the REAL build and the REAL
 * test suite — on this VM that is roughly 15 minutes. Use --fast for
 * the quick loop: layer contracts + build + skill-lint only (the
 * stages that catch structural drift), and run the full gate before
 * pushing.
 *
 * Usage:
 *   npm run preflight            full gate
 *   npm run preflight -- --fast  contracts + build + skill-lint only
 */
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fast = process.argv.includes('--fast');

// H6 eval-replay entry points, probed in order. First existing wins.
// H6 landed as the root npm script `test:eval-replay` (coordinator
// integration, wave 4); the standalone-script paths remain as fallbacks
// if the replay ever moves out of the test suite.
const EVAL_REPLAY_CANDIDATES = [
  'scripts/eval-replay.mjs',
  'packages/agent-runtime/scripts/eval-replay.mjs',
];

function evalReplayStage() {
  const found = EVAL_REPLAY_CANDIDATES.find((rel) => existsSync(join(root, rel)));
  if (found) return { name: 'eval-replay', command: ['node', found] };
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (pkg.scripts && pkg.scripts['test:eval-replay']) {
      return { name: 'eval-replay', command: ['npm', 'run', 'test:eval-replay'] };
    }
  } catch { /* unreadable root package.json — fall through to the skip */ }
  return {
    name: 'eval-replay',
    skipReason: 'H6 eval-replay not present yet (probed: ' + EVAL_REPLAY_CANDIDATES.join(', ') + ', root script test:eval-replay)',
  };
}

const ALL_STAGES = [
  { name: 'layer-contracts', command: ['node', 'scripts/check-layer-contracts.mjs'] },
  { name: 'build', command: ['npm', 'run', 'build'] },
  { name: 'test', command: ['npm', 'test'] },
  { name: 'skill-lint', command: ['node', 'packages/agent-runtime/scripts/skill-lint.mjs'] },
  evalReplayStage(),
];

// --fast keeps the structural stages: contracts, build, skill-lint.
const FAST_STAGES = new Set(['layer-contracts', 'build', 'skill-lint']);
const stages = fast ? ALL_STAGES.filter((s) => FAST_STAGES.has(s.name)) : ALL_STAGES;

console.log(`preflight: ${fast ? 'FAST mode (contracts + build + skill-lint)' : 'full gate'} — ${stages.length} stages, root ${root}`);
console.log('preflight: the full gate runs the real build + full test suite (~15 min on this VM).');

const results = [];
let failed = null;
for (const stage of stages) {
  if (stage.skipReason) {
    console.log(`\n=== ${stage.name}: SKIPPED — ${stage.skipReason}`);
    results.push({ name: stage.name, status: 'SKIPPED', seconds: 0 });
    continue;
  }
  console.log(`\n=== ${stage.name}: ${stage.command.join(' ')}`);
  const started = Date.now();
  const run = spawnSync(stage.command[0], stage.command.slice(1), { cwd: root, stdio: 'inherit' });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  if (run.status === 0) {
    results.push({ name: stage.name, status: 'PASS', seconds });
  } else {
    results.push({ name: stage.name, status: 'FAIL', seconds });
    failed = { name: stage.name, status: run.status ?? 1 };
    break; // fail-fast: later stages are not run, and not claimed.
  }
}

console.log('\n=== preflight summary');
for (const r of results) console.log(`  ${r.status.padEnd(7)} ${r.name} (${r.seconds}s)`);
if (failed) {
  console.log(`preflight: FAIL — stage '${failed.name}' failed; later stages were not run.`);
  process.exit(failed.status || 1);
}
console.log('preflight: PASS');
