// SPDX-License-Identifier: Apache-2.0
// H9: `kriyadot doctor --fix [--dry-run]` CLI contract, against a fake
// API (design adapted from OpenGigantic/hachi (Apache-2.0) — diagnosis
// paired with a repair mode). The CLI is a thin client: repairs happen
// server-side via POST /doctor/fix; these tests pin the request shape,
// the per-fix rendering, and the exit-code rule (the AFTER report
// decides), plus proof that the default diagnosis path is untouched.
import { describe, expect, it } from 'vitest';
import { parseArgs, validateCommand } from '../src/args.js';
import { runCommand } from '../src/commands.js';
import { COMPLETION_FLAGS } from '../src/completion.js';
import { HELP_TEXT } from '../src/help.js';
import type { KriyaDotApi } from '../src/api.js';
import type {
  DoctorFixReportShape,
  DoctorFixResultShape,
  DoctorReportShape,
} from '../src/service-commands.js';
import { makeDeps, makeFakeApi } from './fake-api.js';

function reportWith(checks: DoctorReportShape['checks']): DoctorReportShape {
  const counts = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  return {
    at: 1_700_000_000_000,
    overall: counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : 'ok',
    exitCode: counts.fail > 0 ? 1 : 0,
    counts,
    checks,
  };
}

const FAILING = reportWith([
  { id: 'data-dir', label: 'Data directory', status: 'fail', detail: 'Data directory /data does not exist.', fix: 'Start the server once.' },
  { id: 'providers', label: 'Providers', status: 'warn', detail: 'No API provider is configured.', fix: 'Add a provider API key.' },
]);
const HEALTHY = reportWith([
  { id: 'data-dir', label: 'Data directory', status: 'ok', detail: 'Writable, 42 GB free.' },
  { id: 'providers', label: 'Providers', status: 'warn', detail: 'No API provider is configured.', fix: 'Add a provider API key.' },
]);

const FIXED_ENTRY: DoctorFixResultShape = {
  checkId: 'data-dir',
  label: 'Data directory',
  outcome: 'fixed',
  problem: 'Data directory /data does not exist.',
  action: 'Created the missing data directory /data.',
};
const MANUAL_ENTRY: DoctorFixResultShape = {
  checkId: 'providers',
  label: 'Providers',
  outcome: 'not-fixable',
  problem: 'No API provider is configured.',
  action: 'Configuring a provider means supplying a credential. Suggested fix: Add a provider API key.',
};

interface RecordedCall {
  path: string;
  method?: string;
  body?: unknown;
}

function depsWithFixApi(fixReport: DoctorFixReportShape, plainReport: DoctorReportShape = FAILING) {
  const fake = makeFakeApi({});
  const base = fake.asApi();
  const calls: RecordedCall[] = [];
  const api = {
    ...base,
    request: async (path: string, init?: { method?: string; body?: string }) => {
      calls.push({ path, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
      if (path === '/doctor') return { ok: true, report: plainReport };
      if (path === '/doctor/fix') return { ok: true, ...fixReport };
      throw new Error(`unexpected path ${path}`);
    },
  } as unknown as KriyaDotApi;
  return { deps: makeDeps(fake, { api }), calls };
}

describe('kriyadot doctor --fix', () => {
  it('default doctor (no --fix) never calls the fix route — A14 behaviour unchanged', async () => {
    const { deps, calls } = depsWithFixApi({ dryRun: false, before: FAILING, fixes: [], after: FAILING });
    const code = await runCommand(parseArgs(['doctor']), deps);
    expect(code).toBe(1);
    expect(calls).toEqual([{ path: '/doctor', method: undefined, body: undefined }]);
    expect(deps.stdoutText()).not.toContain('Repairs:');
  });

  it('--fix POSTs to /doctor/fix, renders each repair, and exits on the AFTER report (fail repaired → 0)', async () => {
    const fixReport: DoctorFixReportShape = { dryRun: false, before: FAILING, fixes: [FIXED_ENTRY, MANUAL_ENTRY], after: HEALTHY };
    const { deps, calls } = depsWithFixApi(fixReport);
    const code = await runCommand(parseArgs(['doctor', '--fix']), deps);
    expect(calls).toEqual([{ path: '/doctor/fix', method: 'POST', body: { dryRun: false } }]);
    expect(code).toBe(0);
    const out = deps.stdoutText();
    expect(out).toContain('FAIL  Data directory — Data directory /data does not exist.');
    expect(out).toContain('FIXED      Data directory — Created the missing data directory /data.');
    expect(out).toContain('MANUAL     Providers —');
    expect(out).toContain('After repairs: WARN — 0 failing, 1 warning(s), 1 ok.');
  });

  it('--fix --dry-run sends dryRun:true, renders WOULD FIX, changes nothing, and exits on the (unchanged) report', async () => {
    const wouldFix: DoctorFixResultShape = { ...FIXED_ENTRY, outcome: 'would-fix', action: 'Would create the missing data directory /data.' };
    const fixReport: DoctorFixReportShape = { dryRun: true, before: FAILING, fixes: [wouldFix, MANUAL_ENTRY], after: FAILING };
    const { deps, calls } = depsWithFixApi(fixReport);
    const code = await runCommand(parseArgs(['doctor', '--fix', '--dry-run']), deps);
    expect(calls).toEqual([{ path: '/doctor/fix', method: 'POST', body: { dryRun: true } }]);
    expect(code).toBe(1);
    const out = deps.stdoutText();
    expect(out).toContain('WOULD FIX  Data directory — Would create the missing data directory /data.');
    expect(out).toContain('Dry run — nothing was changed.');
    expect(out).not.toContain('After repairs:');
  });

  it('--dry-run alone is also a repair preview', async () => {
    const fixReport: DoctorFixReportShape = { dryRun: true, before: HEALTHY, fixes: [MANUAL_ENTRY], after: HEALTHY };
    const { deps, calls } = depsWithFixApi(fixReport);
    const code = await runCommand(parseArgs(['doctor', '--dry-run']), deps);
    expect(calls).toEqual([{ path: '/doctor/fix', method: 'POST', body: { dryRun: true } }]);
    expect(code).toBe(0);
  });

  it('a failed repair renders FAILED and the still-failing after report exits 1', async () => {
    const failed: DoctorFixResultShape = { ...FIXED_ENTRY, outcome: 'failed', action: 'Tried to create the data directory /data, but it failed: EACCES' };
    const fixReport: DoctorFixReportShape = { dryRun: false, before: FAILING, fixes: [failed], after: FAILING };
    const { deps } = depsWithFixApi(fixReport);
    const code = await runCommand(parseArgs(['doctor', '--fix']), deps);
    expect(code).toBe(1);
    expect(deps.stdoutText()).toContain('FAILED     Data directory — Tried to create the data directory /data');
    expect(deps.stdoutText()).toContain('After repairs: FAIL');
  });

  it('--fix --json prints the whole fix report', async () => {
    const fixReport: DoctorFixReportShape = { dryRun: false, before: FAILING, fixes: [FIXED_ENTRY], after: HEALTHY };
    const { deps } = depsWithFixApi(fixReport);
    const code = await runCommand(parseArgs(['doctor', '--fix', '--json']), deps);
    expect(code).toBe(0);
    const parsed = JSON.parse(deps.stdoutText()) as DoctorFixReportShape;
    expect(parsed.dryRun).toBe(false);
    expect(parsed.fixes).toEqual([FIXED_ENTRY]);
    expect(parsed.after.overall).toBe('warn');
  });

  it('--fix against an unreachable server gives the same plain FAIL answer and exit 1', async () => {
    const fake = makeFakeApi({});
    const base = fake.asApi();
    const api = {
      ...base,
      request: async () => {
        throw new Error('Cannot reach KriyaDot API at http://localhost:4000: fetch failed');
      },
    } as unknown as KriyaDotApi;
    const deps = makeDeps(fake, { api });
    const code = await runCommand(parseArgs(['doctor', '--fix']), deps);
    expect(code).toBe(1);
    expect(deps.stdoutText()).toContain('FAIL  Server reachable');
    expect(deps.stdoutText()).toContain('Start the server');
  });
});

describe('doctor --fix surface text', () => {
  it('args validation accepts --fix/--dry-run and the usage string names them', () => {
    expect(validateCommand(parseArgs(['doctor', '--fix']))).toBeNull();
    expect(validateCommand(parseArgs(['doctor', '--fix', '--dry-run']))).toBeNull();
    expect(validateCommand(parseArgs(['doctor', 'bogus']))).toContain('kriyadot doctor [--json] [--fix [--dry-run]]');
  });

  it('help describes the repair posture and no longer claims doctor never changes anything', () => {
    expect(HELP_TEXT).toContain('doctor [--json] [--fix [--dry-run]]');
    expect(HELP_TEXT).toContain('By default doctor only');
    expect(HELP_TEXT).toContain('--fix --dry-run previews those repairs and changes nothing');
    expect(HELP_TEXT).not.toContain('doctor never changes anything');
  });

  it('shell completion enumerates the new flags', () => {
    expect(COMPLETION_FLAGS).toContain('--fix');
    expect(COMPLETION_FLAGS).toContain('--dry-run');
  });
});
