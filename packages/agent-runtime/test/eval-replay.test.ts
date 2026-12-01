// SPDX-License-Identifier: Apache-2.0
// H6 — Eval replay through the real agent loop as a BLOCKING CI gate.
//
// This suite IS the gate: it replays every case of the versioned corpus
// (src/eval-replay-corpus.ts) through a real AgentRuntime (scripted
// provider, real governance, real tools, real skill loading) and
// asserts the OUTCOME. Threshold: STRICT — any failing case fails this
// suite, and the dedicated `eval-replay` CI job fails with it. The
// reasoning (deterministic corpus ⇒ failure is never flake; a pass-rate
// floor would hide exactly the regressions this gate exists for) is in
// src/eval-replay.ts's header and in H6.md.
//
// Fidelity caveat (zero paid usage is absolute): providers are scripted,
// so the corpus guards loop BEHAVIOUR — tool selection, governance
// refusals, skill use, spend stops, output shape — not model quality.
//
// Scheduled reports: when EVAL_REPLAY_REPORT_DIR is set (the weekly
// eval-report workflow does this), the suite writes the JSON + Markdown
// report there in afterAll. Locally and in the blocking job the env is
// unset and nothing is written.
//
// The "gate bites" proof lives at the bottom: a deliberately mutated
// expectation MUST be reported as a failure by the runner — asserted
// here as a passing self-test, so the proof runs in CI forever without
// leaving broken code behind.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EVAL_REPLAY_CORPUS } from '../src/eval-replay-corpus.js';
import {
  evaluateReplayExpectations,
  runReplayCase,
  writeReplayReport,
  type ReplayCaseResult,
  type ReplayReport,
} from '../src/eval-replay.js';

// Determinism guards (same pattern as runtime.test.ts): the replay must
// never be perturbed by ambient env — FREE_MODELS_ONLY would refuse the
// scripted mock model, and a stray ceiling env would change H2 cases.
const ENV_KEYS = ['FREE_MODELS_ONLY', 'KRIYADOT_SAFETY_CEILING_TOKENS'];
let savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  // Scheduled-report emission (see header). The report reflects the
  // per-case results collected by the corpus describe block below.
  const dir = process.env['EVAL_REPLAY_REPORT_DIR'];
  if (dir && collected.length > 0) {
    const passed = collected.filter((r) => r.passed).length;
    const report: ReplayReport = {
      corpusVersion: EVAL_REPLAY_CORPUS.version,
      total: collected.length,
      passed,
      failed: collected.length - passed,
      gatePassed: passed === collected.length,
      cases: collected.map((r) => ({
        caseId: r.caseId,
        name: r.name,
        covers: r.covers,
        passed: r.passed,
        failures: r.failures,
        providerCalls: r.outcome.providerCalls,
        toolsAttempted: r.outcome.toolsAttempted,
      })),
    };
    writeReplayReport(report, dir);
  }
});

const collected: ReplayCaseResult[] = [];

describe('eval replay corpus (H6 blocking gate — strict, any failure is red)', () => {
  it('corpus is bounded, uniquely keyed and fully tagged', () => {
    const cases = EVAL_REPLAY_CORPUS.cases;
    expect(cases.length).toBeGreaterThanOrEqual(15);
    expect(cases.length).toBeLessThanOrEqual(24);
    const ids = new Set(cases.map((c) => c.id));
    expect(ids.size).toBe(cases.length);
    for (const c of cases) {
      expect(c.covers.length, c.id).toBeGreaterThan(0);
      expect(c.steps.length + (c.providerError ? 1 : 0), c.id).toBeGreaterThan(0);
    }
  });

  for (const replayCase of EVAL_REPLAY_CORPUS.cases) {
    it(`[${replayCase.id}] ${replayCase.name}`, async () => {
      const result = await runReplayCase(replayCase);
      collected.push(result);
      expect(result.failures, result.failures.join('; ')).toEqual([]);
      expect(result.passed).toBe(true);
    });
  }
});

describe('the gate bites (self-test — a mutated expectation must go red)', () => {
  it('a corpus case with a deliberately wrong expectation is reported FAILED', async () => {
    const base = EVAL_REPLAY_CORPUS.cases.find((c) => c.id === 'plain-answer')!;
    const mutated = {
      ...base,
      id: 'plain-answer-mutated',
      expect: { ...base.expect, finalTextContains: ['definitely-not-in-the-answer-xyz'] },
    };
    const result = await runReplayCase(mutated);
    expect(result.passed).toBe(false);
    expect(result.failures.join(' ')).toContain('definitely-not-in-the-answer-xyz');
  });

  it('a governance regression is caught: expecting a deny that no longer happens fails', async () => {
    const base = EVAL_REPLAY_CORPUS.cases.find((c) => c.id === 'governance-deny')!;
    // Simulate the regression: same case, but the expectation now
    // (wrongly) claims the dangerous handler executed. The evaluator
    // must flag it — this is the shape of a real deny→allow regression
    // surfacing as a red gate.
    const outcome = (await runReplayCase(base)).outcome;
    const verdict = evaluateReplayExpectations(
      { ...base, expect: { ...base.expect, toolsExecuted: ['dangerous_delete'] } },
      outcome,
    );
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.join(' ')).toContain('dangerous_delete');
  });
});
