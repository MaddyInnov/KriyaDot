// SPDX-License-Identifier: Apache-2.0
// H9: `doctor --fix` repair mode (design adapted from
// OpenGigantic/hachi (Apache-2.0) — diagnosis paired with a repair
// mode, re-implemented over KriyaDot's A14 doctor).
//
// Coverage contract:
//   (a) the default diagnosis is unchanged — same check shape, and a
//       plain runDoctor() repairs nothing;
//   (b) a dry run changes nothing on disk (asserted file-by-file);
//   (c) --fix repairs the genuinely fixable findings (missing data
//       dir, unwritable data dir, stale PC grants) and the follow-up
//       diagnosis in the same run reports them healthy;
//   (d) diagnose-only findings (providers/credentials, bridges,
//       resource guard, sandbox) are reported not-fixable and are
//       never acted on.
// Zero paid APIs; all state in tmpdirs.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DOCTOR_FIX_CLASSIFICATION,
  doctorFixClassification,
  fixDataDirFinding,
  runDoctor,
  runDoctorFix,
  type DataDirRepairProbe,
  type DoctorCheck,
  type DoctorSections,
} from '../src/doctor.js';
import { createDoctorRouter } from '../src/doctor-routes.js';
import {
  NodePressureSampler,
  ResourceGuard,
  loadResourceGuardSettings,
} from '../src/resource-guard.js';
import { PcAccessStore } from '@mvp/agent-runtime';

let dir = '';
beforeEach(() => {
  // Fixtures live under the home dir, NOT os.tmpdir(): on this VM /tmp
  // is a 512 MB tmpfs — below doctor's 1 GB disk-warn line — so the
  // REAL data-dir check would warn about disk space for a reason
  // unrelated to the repair under test.
  dir = mkdtempSync(join(homedir(), '.doctor-fix-h9-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const okCheck = (id: string, label: string): DoctorCheck => ({ id, label, status: 'ok', detail: 'fine' });

/** Section overrides that silence every section EXCEPT the real data-dir / pc-access ones. */
function quietSections(): Partial<DoctorSections> {
  return {
    self: () => okCheck('server-self', 'Server self'),
    bridges: () => [],
    providers: async () => [okCheck('providers', 'Providers')],
    sandbox: () => okCheck('plugin-sandbox', 'Plugin sandbox'),
    resourceGuard: () => okCheck('resource-guard', 'Resource guard'),
  };
}

function listFilesRecursive(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${name.name}` : name.name;
      if (name.isDirectory()) walk(join(d, name.name), rel);
      else out.push(rel);
    }
  };
  walk(root, '');
  return out.sort();
}

describe('classification (in code)', () => {
  it('marks exactly data-dir and pc-access fixable among the built-in checks', () => {
    const fixable = Object.entries(DOCTOR_FIX_CLASSIFICATION)
      .filter(([, v]) => v.fixable)
      .map(([k]) => k)
      .sort();
    expect(fixable).toEqual(['data-dir', 'pc-access']);
  });

  it('bridges, unknown ids and settings/credential checks are diagnose-only', () => {
    expect(doctorFixClassification('bridge-codex').fixable).toBe(false);
    expect(doctorFixClassification('providers').fixable).toBe(false);
    expect(doctorFixClassification('resource-guard').fixable).toBe(false);
    expect(doctorFixClassification('plugin-sandbox').fixable).toBe(false);
    expect(doctorFixClassification('server-self').fixable).toBe(false);
    expect(doctorFixClassification('some-future-check').fixable).toBe(false);
  });
});

describe('(a) default diagnosis unchanged', () => {
  it('checks carry exactly the A14 fields — no fix metadata leaks into the report', async () => {
    const report = await runDoctor({ dataDir: dir, sections: quietSections() });
    for (const c of report.checks) {
      expect(Object.keys(c).sort()).toEqual(
        c.fix ? ['detail', 'fix', 'id', 'label', 'status'] : ['detail', 'id', 'label', 'status'],
      );
    }
  });

  it('a plain runDoctor() does NOT create a missing data directory', async () => {
    const missing = join(dir, 'data');
    const report = await runDoctor({ dataDir: missing, sections: quietSections() });
    const dd = report.checks.find((c) => c.id === 'data-dir');
    expect(dd?.status).toBe('fail');
    expect(existsSync(missing)).toBe(false);
  });
});

describe('fixDataDirFinding', () => {
  it('missing dir: dry run reports would-fix and creates nothing; real run creates it', () => {
    const missing = join(dir, 'data');
    const dry = fixDataDirFinding(missing, true);
    expect(dry?.outcome).toBe('would-fix');
    expect(existsSync(missing)).toBe(false);
    const real = fixDataDirFinding(missing, false);
    expect(real?.outcome).toBe('fixed');
    expect(existsSync(missing)).toBe(true);
  });

  it('existing writable dir (the low-disk variant) is not this handler\u2019s repair', () => {
    expect(fixDataDirFinding(dir, false)).toBeNull();
    expect(fixDataDirFinding(dir, true)).toBeNull();
  });

  describe('permission repair (probe seam — root bypasses real mode bits)', () => {
    function fakeProbe(opts: { chmodThrows?: boolean; writableAfter?: boolean }) {
      const state = { writable: false, chmodModes: [] as number[] };
      const probe: DataDirRepairProbe = {
        exists: () => true,
        isWritable: () => state.writable,
        mkdir: () => undefined,
        chmod: (_p, mode) => {
          state.chmodModes.push(mode);
          if (opts.chmodThrows) throw new Error('EPERM: operation not permitted');
          state.writable = opts.writableAfter ?? true;
        },
      };
      return { probe, state };
    }

    it('dry run would-fix and never chmods', () => {
      const { probe, state } = fakeProbe({});
      const attempt = fixDataDirFinding('/data', true, probe);
      expect(attempt?.outcome).toBe('would-fix');
      expect(state.chmodModes).toEqual([]);
    });

    it('chmod 0755 that restores writability is fixed', () => {
      const { probe, state } = fakeProbe({});
      const attempt = fixDataDirFinding('/data', false, probe);
      expect(attempt?.outcome).toBe('fixed');
      expect(state.chmodModes).toEqual([0o755]);
    });

    it('a chmod failure is reported failed, never fixed', () => {
      const { probe } = fakeProbe({ chmodThrows: true });
      const attempt = fixDataDirFinding('/data', false, probe);
      expect(attempt?.outcome).toBe('failed');
      expect(attempt?.action).toMatch(/EPERM/);
    });

    it('chmod that still leaves the dir unwritable is failed, with the ownership hint', () => {
      const { probe } = fakeProbe({ writableAfter: false });
      const attempt = fixDataDirFinding('/data', false, probe);
      expect(attempt?.outcome).toBe('failed');
      expect(attempt?.action).toMatch(/still cannot write/);
    });
  });
});

describe('(b)+(c) runDoctorFix over a fixture environment', () => {
  it('dry run changes nothing on disk; the real fix creates the missing data dir and re-diagnosis is healthy', async () => {
    const missing = join(dir, 'data');
    const deps = { dataDir: missing, sections: quietSections() };

    const dry = await runDoctorFix(deps, { dryRun: true });
    const dryEntry = dry.fixes.find((f) => f.checkId === 'data-dir');
    expect(dryEntry?.outcome).toBe('would-fix');
    expect(dryEntry?.problem).toMatch(/does not exist/);
    // (b) nothing on disk changed, and the after report is the before report.
    expect(existsSync(missing)).toBe(false);
    expect(listFilesRecursive(dir)).toEqual([]);
    expect(dry.after).toBe(dry.before);

    const fixed = await runDoctorFix(deps, { dryRun: false });
    const entry = fixed.fixes.find((f) => f.checkId === 'data-dir');
    expect(entry?.outcome).toBe('fixed');
    expect(existsSync(missing)).toBe(true);
    // (c) the follow-up diagnosis in the same run reports it healthy.
    const after = fixed.after.checks.find((c) => c.id === 'data-dir');
    expect(after?.status).toBe('ok');
  });

  it('stale PC grants: dry run revokes nothing; the real fix revokes exactly the stale grant', async () => {
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const keepDir = join(dir, 'keep');
    const goneDir = join(dir, 'gone');
    mkdirSync(keepDir, { recursive: true });
    mkdirSync(goneDir, { recursive: true });
    const store = new PcAccessStore(dataDir);
    store.addGrant({ path: keepDir, createdVia: 'settings' });
    store.addGrant({ path: goneDir, createdVia: 'settings' });
    rmSync(goneDir, { recursive: true, force: true });

    const guard = new ResourceGuard({
      settings: loadResourceGuardSettings(dataDir),
      sampler: new NodePressureSampler(dataDir),
    });
    try {
      const deps = {
        dataDir,
        host: { dataDir, guard, pcAccessStore: store },
        sections: quietSections(),
      };
      const filesBefore = listFilesRecursive(dataDir);

      const dry = await runDoctorFix(deps, { dryRun: true });
      const dryEntry = dry.fixes.find((f) => f.checkId === 'pc-access');
      expect(dryEntry?.outcome).toBe('would-fix');
      expect(dryEntry?.action).toContain(goneDir);
      // (b) both grants still stored, no file created or removed.
      expect(store.listGrants()).toHaveLength(2);
      expect(listFilesRecursive(dataDir)).toEqual(filesBefore);

      const fixed = await runDoctorFix(deps, { dryRun: false });
      const entry = fixed.fixes.find((f) => f.checkId === 'pc-access');
      expect(entry?.outcome).toBe('fixed');
      // (c) exactly the stale grant is gone; the live grant is untouched.
      const remaining = store.listGrants();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.path).toContain('keep');
      const after = fixed.after.checks.find((c) => c.id === 'pc-access');
      expect(after?.status).toBe('ok');
      // The granted folder itself was never touched.
      expect(existsSync(keepDir)).toBe(true);
    } finally {
      guard.close();
      store.close();
    }
  });
});

describe('(d) diagnose-only findings are never fixed', () => {
  it('providers / bridges / resource-guard findings come back not-fixable with their instructions', async () => {
    const sections: Partial<DoctorSections> = {
      ...quietSections(),
      bridges: () => [
        {
          id: 'bridge-codex',
          label: 'Bridge — Codex',
          status: 'warn',
          detail: 'Found a program named "codex" on this machine, but it isn\u2019t OpenAI Codex.',
          fix: 'Install the real Codex.',
        },
      ],
      providers: async () => [
        {
          id: 'providers',
          label: 'Providers',
          status: 'warn',
          detail: 'No API provider is configured — chat turns have nowhere to go.',
          fix: 'Add a provider API key in Settings → Providers.',
        },
      ],
      resourceGuard: () => ({
        id: 'resource-guard',
        label: 'Resource guard',
        status: 'warn',
        detail: 'The resource guard is disabled.',
        fix: 'Re-enable it in Activity → Health.',
      }),
    };
    const res = await runDoctorFix({ dataDir: dir, sections }, { dryRun: false });
    expect(res.fixes.map((f) => f.checkId)).toEqual(['bridge-codex', 'providers', 'resource-guard']);
    for (const f of res.fixes) {
      expect(f.outcome).toBe('not-fixable');
      expect(f.action).toContain('Suggested fix:');
    }
    // Nothing was "repaired": the after diagnosis reports the same states.
    expect(res.after.checks.find((c) => c.id === 'providers')?.status).toBe('warn');
    expect(res.after.checks.find((c) => c.id === 'resource-guard')?.status).toBe('warn');
  });

  it('a throwing fix handler degrades to a failed entry, never a crash', async () => {
    const sections: Partial<DoctorSections> = {
      ...quietSections(),
      providers: async () => [{ id: 'providers', label: 'Providers', status: 'warn', detail: 'none configured' }],
    };
    const res = await runDoctorFix(
      {
        dataDir: dir,
        sections,
        fixes: {
          providers: () => {
            throw new Error('handler exploded');
          },
        },
      },
      { dryRun: false },
    );
    const entry = res.fixes.find((f) => f.checkId === 'providers');
    expect(entry?.outcome).toBe('failed');
    expect(entry?.action).toMatch(/handler exploded/);
  });

  it('an all-ok diagnosis produces an empty fixes list', async () => {
    const res = await runDoctorFix(
      { dataDir: dir, sections: { ...quietSections(), dataDir: () => okCheck('data-dir', 'Data directory'), pcAccess: () => okCheck('pc-access', 'PC file access grants') } },
      { dryRun: false },
    );
    expect(res.fixes).toEqual([]);
  });
});

describe('POST /api/doctor/fix route', () => {
  it('dry run reports would-fix and creates nothing; the real run creates the data dir', async () => {
    const missing = join(dir, 'data');
    const guard = new ResourceGuard({
      settings: loadResourceGuardSettings(dir),
      sampler: new NodePressureSampler(dir),
    });
    guard.sampleNow();
    const app = express();
    app.use('/api/doctor', createDoctorRouter({ dataDir: missing, guard }));
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const post = async (body: unknown) =>
        fetch(`http://127.0.0.1:${port}/api/doctor/fix`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

      const dryRes = await post({ dryRun: true });
      expect(dryRes.status).toBe(200);
      const dryBody = (await dryRes.json()) as {
        ok: boolean;
        dryRun: boolean;
        fixes: Array<{ checkId: string; outcome: string }>;
      };
      expect(dryBody.ok).toBe(true);
      expect(dryBody.dryRun).toBe(true);
      expect(dryBody.fixes.find((f) => f.checkId === 'data-dir')?.outcome).toBe('would-fix');
      expect(existsSync(missing)).toBe(false);

      const realRes = await post({});
      expect(realRes.status).toBe(200);
      const realBody = (await realRes.json()) as {
        dryRun: boolean;
        fixes: Array<{ checkId: string; outcome: string }>;
        after: { checks: DoctorCheck[] };
      };
      expect(realBody.dryRun).toBe(false);
      expect(realBody.fixes.find((f) => f.checkId === 'data-dir')?.outcome).toBe('fixed');
      expect(existsSync(missing)).toBe(true);
      expect(realBody.after.checks.find((c) => c.id === 'data-dir')?.status).toBe('ok');
      // Whatever else the real diagnosis found on this machine, none of
      // it was "repaired" — only the data-dir entry may be fixed.
      for (const f of realBody.fixes) {
        if (f.checkId !== 'data-dir') expect(f.outcome).toBe('not-fixable');
      }
    } finally {
      server.close();
      guard.close();
    }
  });
});
