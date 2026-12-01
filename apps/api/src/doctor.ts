// SPDX-License-Identifier: Apache-2.0
// `kriyadot doctor` — one-shot operations health report (A14, Timon
// parity programme).
//
// WHY THIS EXISTS
//   When a self-hosted install misbehaves, the operator's first question
//   is "what is actually wrong on THIS machine?" — is the data dir
//   writable, is that `codex` on PATH the real CLI or a namesake, is the
//   pinned CLI path honoured, is any provider configured, are the PC
//   folder grants sane, does this platform even have a plugin sandbox
//   backend? Before A14 each answer lived in a different subsystem.
//   Doctor runs every one of those checks ONCE, in plain words, one line
//   per check with ok / warn / fail and a fix hint, and exits non-zero
//   when anything FAILS (warnings never fail the run).
//
// DESIGN RULES (deliberate, do not "improve" away)
//   - Diagnosis REPORTS, it never fixes. No check writes, deletes,
//     repairs, re-probes destructively, or changes a setting. (The one
//     apparent exception — bridge identity probes spawn `--version` —
//     is the existing A8 read-only probe, cached by path+size+mtime.)
//   - Repair is a SEPARATE, explicitly-invoked path (H9, below):
//     runDoctorFix() first runs the unchanged diagnosis, then applies
//     only the repairs registered as safely auto-fixable, then re-runs
//     the diagnosis so the caller sees the post-repair truth. The
//     default report — and the CLI's default output — are byte-for-byte
//     what A14 shipped; nothing repairs unless the operator asked.
//   - Every subsystem check REUSES the machinery that subsystem already
//     ships: the self snapshot is B3's getSelfSnapshot() contract (no
//     re-implemented pressure sampling), bridge lines come from A8's
//     resolveVerifiedCliExecutable + the A2 manifest set (all eight
//     bridges), sign-in state from the A6 file-shape credential probe
//     (no token bytes are read), provider health is CONFIG PRESENCE ONLY
//     from listProviders — doctor makes no provider calls, paid or
//     otherwise. A reachability probe exists only where a subsystem
//     already performs one for free; none was added here.
//   - A check that throws becomes a FAIL line naming the error — doctor
//     itself never crashes halfway through the list.
//   - Thresholds speak the app's one pressure language: disk warn
//     < 1 GB free / fail < 200 MB free, identical to Sentinel and the
//     B3 resource guard.
//
// SURFACES
//   - GET /api/doctor (doctor-routes.ts) returns the report as JSON.
//   - POST /api/doctor/fix (H9) runs the repair path: body
//     { dryRun?: boolean } → { dryRun, before, fixes, after }.
//   - `kriyadot doctor [--json]` (packages/cli) renders the same report
//     and maps fail → exit 1; `kriyadot doctor --fix [--dry-run]`
//     drives the repair path. The report shape below is the contract
//     both consume; the CLI must not re-derive statuses.

import { accessSync, chmodSync, constants, existsSync, mkdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import {
  ALL_CLI_BRIDGE_IDS,
  CLI_BRIDGE_META,
  PcAccessStore,
  bridgeHasUsableToken,
  bridgeNamesakeMessage,
  bridgePinnedMessage,
  resolveVerifiedCliExecutable,
  type DetectOptions,
} from '@mvp/agent-runtime';
import { pluginSandboxStatusSync } from '@mvp/plugins';
import { getSelfSnapshot } from './resource-guard-routes.js';
import type { ResourceGuard, SelfSnapshot, SelfSnapshotCounts } from './resource-guard.js';
import { listProviders } from './providers.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  id: string;
  label: string;
  status: DoctorStatus;
  /** One plain-language sentence (or two) describing what was found. */
  detail: string;
  /** What to do about it, when status is warn/fail and a fix exists. */
  fix?: string;
}

export interface DoctorReport {
  at: number;
  overall: DoctorStatus;
  /** Process exit code for the CLI verb: 0 unless any check failed. */
  exitCode: 0 | 1;
  counts: { ok: number; warn: number; fail: number };
  checks: DoctorCheck[];
}

/**
 * Injectable check sections — production defaults are built by
 * defaultDoctorSections(); tests substitute fakes (e.g. a namesake CLI
 * bridge section) without touching the aggregation/exit-code logic.
 */
export interface DoctorSections {
  self: () => DoctorCheck;
  dataDir: () => DoctorCheck;
  bridges: () => DoctorCheck[];
  providers: () => Promise<DoctorCheck[]>;
  pcAccess: () => DoctorCheck;
  sandbox: () => DoctorCheck;
  resourceGuard: () => DoctorCheck;
}

export interface DoctorDeps {
  dataDir: string;
  /** Live host (guard + stores) for the production sections. */
  host?: DoctorHost;
  /** Section overrides — tests substitute fakes per section. */
  sections?: Partial<DoctorSections>;
}

const MB = 1024 * 1024;
const DISK_WARN_FREE = 1024 * MB; // Sentinel/B3 soft floor
const DISK_FAIL_FREE = 200 * MB; // Sentinel/B3 hard floor

function fmtMb(bytes: number): string {
  return bytes >= 1024 * MB ? `${(bytes / (1024 * MB)).toFixed(1)} GB` : `${Math.round(bytes / MB)} MB`;
}

// ---------------------------------------------------------------------------
// Production sections
// ---------------------------------------------------------------------------

function selfCheck(getSnapshot: () => SelfSnapshot): DoctorCheck {
  const snap = getSnapshot();
  const rss = snap.process.rssBytes != null ? fmtMb(snap.process.rssBytes) : 'unknown';
  const counts = snap.counts;
  const parts = [
    `up ${Math.round(snap.uptimeSeconds)}s`,
    `RSS ${rss}`,
    `${counts.activeTurns ?? 0} active turn(s)`,
    `${counts.pendingApprovals ?? 0} pending approval(s)`,
  ];
  if (snap.guard.level === 'hard') {
    return {
      id: 'server-self',
      label: 'Server self',
      status: 'warn',
      detail: `Server is running under hard resource pressure (${parts.join(', ')}).`,
      fix: 'See the resource-guard line below; new optional work is being shed until pressure clears.',
    };
  }
  return { id: 'server-self', label: 'Server self', status: 'ok', detail: `Server process healthy — ${parts.join(', ')}.` };
}

function dataDirCheck(dataDir: string): DoctorCheck {
  const label = 'Data directory';
  if (!existsSync(dataDir)) {
    return {
      id: 'data-dir',
      label,
      status: 'fail',
      detail: `Data directory ${dataDir} does not exist.`,
      fix: 'Start the server once so it can create its data directory, or point DATA_DIR at an existing folder.',
    };
  }
  try {
    accessSync(dataDir, constants.W_OK);
  } catch {
    return {
      id: 'data-dir',
      label,
      status: 'fail',
      detail: `Data directory ${dataDir} is not writable by this process.`,
      fix: 'Fix the folder permissions for the user running KriyaDot, or move DATA_DIR somewhere writable.',
    };
  }
  let free: number | null = null;
  try {
    const st = statfsSync(dataDir);
    free = Number(st.bfree) * Number(st.bsize);
  } catch {
    free = null;
  }
  if (free === null) {
    return { id: 'data-dir', label, status: 'warn', detail: `Data directory ${dataDir} is writable; free disk space could not be measured.` };
  }
  if (free <= DISK_FAIL_FREE) {
    return {
      id: 'data-dir',
      label,
      status: 'fail',
      detail: `Only ${fmtMb(free)} free on the data-dir filesystem — below the ${fmtMb(DISK_FAIL_FREE)} floor.`,
      fix: 'Free disk space now; updates, downloads and the audit database will start failing.',
    };
  }
  if (free <= DISK_WARN_FREE) {
    return {
      id: 'data-dir',
      label,
      status: 'warn',
      detail: `${fmtMb(free)} free on the data-dir filesystem — below the ${fmtMb(DISK_WARN_FREE)} comfort line.`,
      fix: 'Free disk space soon; doctor fails this check under 200 MB free.',
    };
  }
  return { id: 'data-dir', label, status: 'ok', detail: `Writable, ${fmtMb(free)} free on its filesystem.` };
}

/**
 * One line per bridge from the A2 manifest set (all eight). Semantics:
 * a bridge that is simply not installed is OK (bridges are optional);
 * a namesake is a WARN with A8's plain-words refusal; a user PIN that
 * is missing or fails identity is a FAIL (the user configured it
 * explicitly, so silence would hide their mistake); verified-but-not-
 * signed-in is a WARN naming the CLI's own sign-in command.
 */
export function bridgeChecks(detectOpts: DetectOptions = {}): DoctorCheck[] {
  return ALL_CLI_BRIDGE_IDS.map((id) => {
    const meta = CLI_BRIDGE_META[id];
    const label = `Bridge — ${meta.label}`;
    const resolution = resolveVerifiedCliExecutable(id, detectOpts);
    if (resolution.pinned && resolution.pinned.status !== 'verified') {
      return {
        id: `bridge-${id}`,
        label,
        status: 'fail',
        detail: bridgePinnedMessage(id, resolution.pinned),
        fix: 'Fix or clear the pinned CLI path in Settings → Providers.',
      };
    }
    if (resolution.path) {
      const signedIn = bridgeHasUsableToken(id, detectOpts.homeDir);
      const via = resolution.pinned ? ' (via your pinned path)' : '';
      if (signedIn) {
        return {
          id: `bridge-${id}`,
          label,
          status: 'ok',
          detail: `${meta.label} verified at ${resolution.path}${via} and signed in.`,
        };
      }
      return {
        id: `bridge-${id}`,
        label,
        status: 'warn',
        detail: `${meta.label} verified at ${resolution.path}${via}, but no usable sign-in was found for it.`,
        fix: `Sign in with \`${meta.signInCommand}\` in a terminal, then connect the bridge in Settings → Providers.`,
      };
    }
    if (resolution.namesake) {
      return {
        id: `bridge-${id}`,
        label,
        status: 'warn',
        detail: bridgeNamesakeMessage(id, resolution.namesake),
        fix: `Install the real ${meta.label} (${meta.installCommand}), or pin the correct binary in Settings → Providers.`,
      };
    }
    return {
      id: `bridge-${id}`,
      label,
      status: 'ok',
      detail: `${meta.label} is not installed on this machine (optional — only needed if you want this bridge).`,
    };
  });
}

async function providerChecks(dataDir: string): Promise<DoctorCheck[]> {
  const providers = await listProviders(dataDir);
  const configured = providers.filter((p) => p.configured);
  if (configured.length === 0) {
    return [
      {
        id: 'providers',
        label: 'Providers',
        status: 'warn',
        detail: 'No API provider is configured — chat turns have nowhere to go.',
        fix: 'Add a provider API key in Settings → Providers, or connect a CLI bridge above.',
      },
    ];
  }
  const names = configured.map((p) => p.name);
  const shown = names.slice(0, 8).join(', ') + (names.length > 8 ? `, +${names.length - 8} more` : '');
  return [
    {
      id: 'providers',
      label: 'Providers',
      status: 'ok',
      detail: `${configured.length} provider(s) configured: ${shown}. Configuration presence only — doctor made no provider calls.`,
    },
  ];
}

function pcAccessCheck(dataDir: string, store?: PcAccessStore): DoctorCheck {
  const label = 'PC file access grants';
  let grants: Array<{ path: string }> | null = null;
  if (store) {
    grants = store.listGrants();
  } else if (!existsSync(join(dataDir, 'pc-access.db'))) {
    return { id: 'pc-access', label, status: 'ok', detail: 'No folder grants yet — the grant store has not been created, which is normal on a fresh install.' };
  } else {
    // The store file exists, so opening it creates nothing new.
    grants = new PcAccessStore(dataDir).listGrants();
  }
  if (!grants) return { id: 'pc-access', label, status: 'ok', detail: 'Grant store not present.' };
  const missing = grants.filter((g) => !existsSync(g.path));
  if (missing.length > 0) {
    return {
      id: 'pc-access',
      label,
      status: 'warn',
      detail: `${grants.length} folder grant(s) stored; ${missing.length} point at folders that no longer exist (first: ${missing[0]!.path}).`,
      fix: 'Revoke the stale grants in Settings → Permissions → PC file access; they grant nothing while the folder is gone.',
    };
  }
  return { id: 'pc-access', label, status: 'ok', detail: `${grants.length} folder grant(s) stored, all pointing at existing folders.` };
}

function sandboxCheck(): DoctorCheck {
  const label = 'Plugin sandbox';
  const status = pluginSandboxStatusSync();
  if (status.disabledByHost) {
    return {
      id: 'plugin-sandbox',
      label,
      status: 'warn',
      detail: 'The plugin sandbox is disabled by host configuration (KRIYADOT_PLUGIN_SANDBOX=off), so restrictive plugins refuse to run.',
      fix: 'Unset KRIYADOT_PLUGIN_SANDBOX unless you deliberately run without the sandbox; permissive plugins then need KRIYADOT_PLUGIN_ALLOW_UNSANDBOXED=1.',
    };
  }
  if (status.backend === 'landlock') {
    return { id: 'plugin-sandbox', label, status: 'ok', detail: 'Landlock backend available (Linux) — restrictive plugins are kernel-confined to their declared permissions (OPEN-2).' };
  }
  if (status.backend === 'seatbelt') {
    return {
      id: 'plugin-sandbox',
      label,
      status: 'warn',
      detail: 'Seatbelt backend (macOS) — profiles are generated per plugin, but execution is unverified on macOS (OPEN-2 platform caveat).',
    };
  }
  return {
    id: 'plugin-sandbox',
    label,
    status: 'warn',
    detail: `No kernel sandbox backend on ${status.platform} — restrictive plugins refuse to run there rather than running unconfined (OPEN-2 fail-closed caveat).`,
    fix: 'Run executable plugins on Linux (Landlock) for kernel confinement; signature verification still works on every platform.',
  };
}

function resourceGuardCheck(getSnapshot: () => SelfSnapshot): DoctorCheck {
  const label = 'Resource guard';
  const guard = getSnapshot().guard;
  if (!guard.enabled) {
    return {
      id: 'resource-guard',
      label,
      status: 'warn',
      detail: 'The resource guard is disabled — nothing sheds new optional work under memory/lag/disk pressure.',
      fix: 'Re-enable it in Activity → Health, or unset KRIYADOT_RESOURCE_GUARD=0.',
    };
  }
  if (guard.shedding) {
    return {
      id: 'resource-guard',
      label,
      status: 'warn',
      detail: `Currently SHEDDING new optional work (${guard.denialCount} refusal(s) so far)${guard.lastDenial ? `: ${guard.lastDenial.reason}` : ''}.`,
      fix: 'No action needed — shedding clears automatically when pressure drops; in-flight work is never touched.',
    };
  }
  if (guard.level === 'hard' && !guard.shedEnabled) {
    return {
      id: 'resource-guard',
      label,
      status: 'warn',
      detail: 'Hard pressure measured, but shedding is disabled (monitor-only mode), so no work is being refused.',
    };
  }
  return {
    id: 'resource-guard',
    label,
    status: 'ok',
    detail: `Monitoring on, pressure level "${guard.level}"${guard.shedEnabled ? ', shedding armed' : ' (monitor-only)'}.`,
  };
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

export interface DoctorHost {
  dataDir: string;
  guard: ResourceGuard;
  counts?: () => SelfSnapshotCounts;
  pcAccessStore?: PcAccessStore;
  /** Bridge detection overrides (tests: fake PATH/home). */
  detectOpts?: DetectOptions;
}

/** Production sections bound to a live host (guard + stores). */
export function defaultDoctorSections(host: DoctorHost): DoctorSections {
  const getSnapshot = (): SelfSnapshot =>
    getSelfSnapshot({ guard: host.guard, dataDir: host.dataDir, counts: host.counts });
  return {
    self: () => selfCheck(getSnapshot),
    dataDir: () => dataDirCheck(host.dataDir),
    bridges: () => bridgeChecks(host.detectOpts ?? {}),
    providers: () => providerChecks(host.dataDir),
    pcAccess: () => pcAccessCheck(host.dataDir, host.pcAccessStore),
    sandbox: () => sandboxCheck(),
    resourceGuard: () => resourceGuardCheck(getSnapshot),
  };
}

const STATUS_RANK: Record<DoctorStatus, number> = { ok: 0, warn: 1, fail: 2 };

function failedSection(id: string, label: string, err: unknown): DoctorCheck {
  return {
    id,
    label,
    status: 'fail',
    detail: `This check itself failed to run: ${err instanceof Error ? err.message : String(err)}`,
    fix: 'Read the server log for the underlying error, then re-run doctor.',
  };
}

/**
 * Run the full report. Sections run in a fixed, human-sensible order;
 * a throwing section degrades to a FAIL line instead of aborting the
 * report. Exit code is 1 exactly when at least one check failed.
 */
export async function runDoctor(deps: DoctorDeps): Promise<DoctorReport> {
  const sections: DoctorSections = {
    ...(deps.host
      ? defaultDoctorSections(deps.host)
      : {
          self: () => {
            throw new Error('no host wired for the self snapshot');
          },
          dataDir: () => dataDirCheck(deps.dataDir),
          bridges: () => bridgeChecks(),
          providers: () => providerChecks(deps.dataDir),
          pcAccess: () => pcAccessCheck(deps.dataDir),
          sandbox: () => sandboxCheck(),
          resourceGuard: () => {
            throw new Error('no host wired for the resource guard');
          },
        }),
    ...(deps.sections ?? {}),
  };
  const checks: DoctorCheck[] = [];
  const push = (id: string, label: string, fn: () => DoctorCheck): void => {
    try {
      checks.push(fn());
    } catch (err) {
      checks.push(failedSection(id, label, err));
    }
  };
  push('server-self', 'Server self', sections.self);
  push('data-dir', 'Data directory', sections.dataDir);
  try {
    checks.push(...sections.bridges());
  } catch (err) {
    checks.push(failedSection('bridges', 'Bridges', err));
  }
  try {
    checks.push(...(await sections.providers()));
  } catch (err) {
    checks.push(failedSection('providers', 'Providers', err));
  }
  push('pc-access', 'PC file access grants', sections.pcAccess);
  push('plugin-sandbox', 'Plugin sandbox', sections.sandbox);
  push('resource-guard', 'Resource guard', sections.resourceGuard);

  const counts = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };
  const overall = checks.reduce<DoctorStatus>(
    (worst, c) => (STATUS_RANK[c.status] > STATUS_RANK[worst] ? c.status : worst),
    'ok',
  );
  return { at: Date.now(), overall, exitCode: counts.fail > 0 ? 1 : 0, counts, checks };
}

/** Plain-text rendering (server log / debugging; the CLI renders its own). */
export function formatDoctorReport(report: DoctorReport): string {
  const lines = report.checks.map((c) => {
    const head = `${c.status.toUpperCase().padEnd(4)}  ${c.label} — ${c.detail}`;
    return c.fix && c.status !== 'ok' ? `${head}\n      Fix: ${c.fix}` : head;
  });
  lines.push(
    `Result: ${report.overall.toUpperCase()} — ${report.counts.fail} failing, ${report.counts.warn} warning(s), ${report.counts.ok} ok.`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Repair mode (H9) — `doctor --fix`
//
// Design adapted from OpenGigantic/hachi (Apache-2.0): Hachi's doctor
// pairs diagnosis with a repair mode; KriyaDot's A14 doctor stopped at
// diagnosis. The repair posture here follows the dry-run-first rule our
// own service installer already uses (service install/uninstall print
// the plan and change nothing without an explicit go-ahead):
//
//   - Repairs run ONLY when explicitly invoked (CLI --fix → POST
//     /api/doctor/fix). The default diagnosis above is untouched.
//   - Every finding is classified below, in code, as safely auto-fixable
//     or diagnose-only. A finding is fixable ONLY when its repair is a
//     mechanical, reversible-in-effect operation on KriyaDot's own
//     state with no judgement call: creating our missing data
//     directory, restoring write permission on that same directory, and
//     revoking PC folder grants whose folder no longer exists (they
//     grant nothing while the folder is gone, and revoking one deletes
//     no user content — only the stale grant row).
//   - Everything involving credentials (bridge sign-ins, provider
//     keys), external installs, deliberate operator settings (resource
//     guard off, sandbox disabled by host env), platform limits (no
//     sandbox backend, low disk — freeing space would mean deleting
//     user content), or transient runtime state (pressure, shedding)
//     stays diagnose-only: the fix run reports it as not-fixable WITH
//     the check's own printed instruction, and never attempts it.
//   - --dry-run reports what WOULD change and changes nothing: fix
//     handlers receive dryRun and must not mutate in that mode.
//   - Nothing destructive: no user content is ever deleted. The only
//     removal anywhere in this section is the stale grant rows above.
// ---------------------------------------------------------------------------

export type DoctorFixOutcome = 'fixed' | 'would-fix' | 'failed' | 'not-fixable';

export interface DoctorFixResult {
  checkId: string;
  label: string;
  outcome: DoctorFixOutcome;
  /** The finding, in the check's own words — what was wrong. */
  problem: string;
  /** What was done, what would be done, or why nothing was done. */
  action: string;
}

export interface DoctorFixReport {
  dryRun: boolean;
  /** The diagnosis the repairs were based on. */
  before: DoctorReport;
  /** One entry per non-ok check in `before`, in report order. */
  fixes: DoctorFixResult[];
  /** Post-repair diagnosis. On a dry run nothing changed, so this IS `before`. */
  after: DoctorReport;
}

export interface DoctorFixClassification {
  fixable: boolean;
  /** Why this finding class is (or is not) safe to repair automatically. */
  rationale: string;
}

/**
 * The finding-by-finding classification, in code (the H9 item log
 * carries the same table for humans). Keyed by check id; bridge checks
 * are classified by their `bridge-` prefix in doctorFixClassification().
 * A check id with no entry and no handler is diagnose-only by default —
 * new checks never become repairable by accident.
 */
export const DOCTOR_FIX_CLASSIFICATION: Readonly<Record<string, DoctorFixClassification>> = {
  'server-self': {
    fixable: false,
    rationale:
      'Resource pressure is transient runtime state, not broken state — there is nothing to repair; it clears when load drops.',
  },
  'data-dir': {
    fixable: true,
    rationale:
      'A missing data directory is safely created, and write permission on our own data directory is safely restored (mode 0755, then re-verified). Low-disk variants of this check are NOT repaired — freeing space would mean deleting user content.',
  },
  providers: {
    fixable: false,
    rationale:
      'Configuring a provider means supplying a credential, which is always the user\u2019s decision — doctor never invents or writes API keys.',
  },
  'pc-access': {
    fixable: true,
    rationale:
      'A grant pointing at a folder that no longer exists grants nothing; revoking the stale row removes no user content and changes no effective access. Grants to existing folders are never touched.',
  },
  'plugin-sandbox': {
    fixable: false,
    rationale:
      'A disabled sandbox is a deliberate host configuration (env var), and a missing backend is a platform limit — neither is doctor\u2019s to override or install around.',
  },
  'resource-guard': {
    fixable: false,
    rationale:
      'A disabled guard is an explicit operator choice (Settings toggle or KRIYADOT_RESOURCE_GUARD env); silently re-enabling it would override that decision, and shedding/pressure states are transient.',
  },
  'server-reachable': {
    fixable: false,
    rationale: 'The server is not running, so there is no doctor on the other side to repair anything — start the server first.',
  },
};

/** Classification for any check id (bridge-* ids share one rationale). */
export function doctorFixClassification(checkId: string): DoctorFixClassification {
  if (checkId.startsWith('bridge-')) {
    return {
      fixable: false,
      rationale:
        'Bridge findings need the user: installing the real CLI, fixing a pinned path in Settings, or signing in with the CLI\u2019s own command (a credential action) — none is a safe automatic repair.',
    };
  }
  return (
    DOCTOR_FIX_CLASSIFICATION[checkId] ?? {
      fixable: false,
      rationale: 'No repair is registered for this check; it is diagnosis-only.',
    }
  );
}

export interface DoctorFixContext {
  dataDir: string;
  host?: DoctorHost;
  dryRun: boolean;
}

export interface DoctorFixAttempt {
  outcome: 'fixed' | 'would-fix' | 'failed';
  /** What was done / would be done / was attempted, in plain words. */
  action: string;
}

/**
 * A repair handler for one check id. Returns the attempt, or null when
 * THIS finding is not the safely-repairable variant of its check (e.g.
 * the data-dir check failing on low disk rather than a missing folder).
 * Handlers must honour ctx.dryRun by mutating nothing.
 */
export type DoctorFixHandler = (check: DoctorCheck, ctx: DoctorFixContext) => DoctorFixAttempt | null;

// --- data-dir repair --------------------------------------------------------

/**
 * Filesystem probe seam for the data-dir repair, so the permission
 * branch is unit-testable even where the test process runs as root
 * (root bypasses mode bits, so a chmod-based fixture cannot reproduce
 * "not writable" against the real fs there). Production uses the real
 * probe below.
 */
export interface DataDirRepairProbe {
  exists: (p: string) => boolean;
  isWritable: (p: string) => boolean;
  mkdir: (p: string) => void;
  chmod: (p: string, mode: number) => void;
}

const realDataDirProbe: DataDirRepairProbe = {
  exists: (p) => existsSync(p),
  isWritable: (p) => {
    try {
      accessSync(p, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  mkdir: (p) => {
    mkdirSync(p, { recursive: true });
  },
  chmod: (p, mode) => {
    chmodSync(p, mode);
  },
};

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Repair the two mechanical data-dir findings: a missing directory
 * (create it) and a directory this process cannot write (restore mode
 * 0755 — owner rwx, group/other rx — then RE-VERIFY writability; a
 * chmod that does not restore writability, e.g. foreign ownership or a
 * read-only mount, is reported as failed, never as fixed). Any other
 * data-dir finding (low disk) returns null: not this handler's repair.
 */
export function fixDataDirFinding(
  dataDir: string,
  dryRun: boolean,
  probe: DataDirRepairProbe = realDataDirProbe,
): DoctorFixAttempt | null {
  if (!probe.exists(dataDir)) {
    if (dryRun) {
      return { outcome: 'would-fix', action: `Would create the missing data directory ${dataDir}.` };
    }
    try {
      probe.mkdir(dataDir);
    } catch (err) {
      return {
        outcome: 'failed',
        action: `Tried to create the data directory ${dataDir}, but it failed: ${errText(err)}`,
      };
    }
    return probe.exists(dataDir)
      ? { outcome: 'fixed', action: `Created the missing data directory ${dataDir}.` }
      : { outcome: 'failed', action: `Created ${dataDir}, but it still does not exist afterwards — check the parent folder.` };
  }
  if (!probe.isWritable(dataDir)) {
    if (dryRun) {
      return {
        outcome: 'would-fix',
        action: `Would restore write permission on the data directory ${dataDir} (mode 0755).`,
      };
    }
    try {
      probe.chmod(dataDir, 0o755);
    } catch (err) {
      return {
        outcome: 'failed',
        action:
          `Tried to restore write permission on ${dataDir} (mode 0755), but it failed: ${errText(err)} ` +
          'The folder is likely owned by another user — fix its ownership manually, or move DATA_DIR.',
      };
    }
    return probe.isWritable(dataDir)
      ? { outcome: 'fixed', action: `Restored write permission on the data directory ${dataDir} (mode 0755).` }
      : {
          outcome: 'failed',
          action:
            `Set mode 0755 on ${dataDir}, but this process still cannot write to it — it is likely owned by ` +
            'another user or on a read-only mount. Fix ownership manually, or move DATA_DIR.',
        };
  }
  return null;
}

// --- pc-access repair -------------------------------------------------------

/**
 * Repair the stale-grants finding: revoke exactly the grants whose
 * folder no longer exists. The store is the host's live store when one
 * is wired; otherwise it is opened only when its file already exists
 * (mirroring pcAccessCheck — opening a store creates the file, which a
 * dry run must never do). Grants to existing folders are never touched,
 * and no folder or file content is ever deleted — only stale grant rows.
 */
export function fixPcAccessFinding(
  dataDir: string,
  dryRun: boolean,
  hostStore?: PcAccessStore,
): DoctorFixAttempt | null {
  let ownStore: PcAccessStore | null = null;
  let store: PcAccessStore;
  if (hostStore) {
    store = hostStore;
  } else {
    if (!existsSync(join(dataDir, 'pc-access.db'))) return null;
    ownStore = new PcAccessStore(dataDir);
    store = ownStore;
  }
  try {
    const stale = store.listGrants().filter((g) => !existsSync(g.path));
    if (stale.length === 0) return null;
    const names = stale.map((g) => g.path).join(', ');
    if (dryRun) {
      return {
        outcome: 'would-fix',
        action: `Would revoke ${stale.length} stale folder grant(s) whose folder no longer exists: ${names}.`,
      };
    }
    let revoked = 0;
    for (const g of stale) {
      if (store.revokeGrant(g.id)) revoked++;
    }
    return revoked === stale.length
      ? {
          outcome: 'fixed',
          action:
            `Revoked ${revoked} stale folder grant(s) whose folder no longer exists: ${names}. ` +
            'No files were touched — the folders were already gone, so the grants gave access to nothing.',
        }
      : {
          outcome: 'failed',
          action:
            `Revoked ${revoked} of ${stale.length} stale grant(s); the rest could not be removed — ` +
            'revoke them in Settings → Permissions → PC file access.',
        };
  } finally {
    ownStore?.close();
  }
}

/** Production fix handlers, bound to the same deps the diagnosis used. */
export function defaultDoctorFixHandlers(deps: DoctorDeps): Partial<Record<string, DoctorFixHandler>> {
  return {
    'data-dir': (_check, ctx) => fixDataDirFinding(ctx.dataDir, ctx.dryRun),
    'pc-access': (_check, ctx) => fixPcAccessFinding(ctx.dataDir, ctx.dryRun, ctx.host?.pcAccessStore),
  };
}

export interface DoctorFixDeps extends DoctorDeps {
  /** Fix-handler overrides — tests substitute fakes per check id. */
  fixes?: Partial<Record<string, DoctorFixHandler>>;
}

/**
 * The repair run: diagnose (unchanged runDoctor), attempt the
 * registered repair for each non-ok check, then diagnose again so
 * `after` is measured truth rather than the handlers' claims. A
 * throwing handler degrades to a 'failed' entry, never a crash. On a
 * dry run handlers mutate nothing and `after` is the same report
 * object as `before`.
 */
export async function runDoctorFix(
  deps: DoctorFixDeps,
  opts: { dryRun: boolean },
): Promise<DoctorFixReport> {
  const before = await runDoctor(deps);
  const handlers: Partial<Record<string, DoctorFixHandler>> = {
    ...defaultDoctorFixHandlers(deps),
    ...(deps.fixes ?? {}),
  };
  const ctx: DoctorFixContext = { dataDir: deps.dataDir, host: deps.host, dryRun: opts.dryRun };
  const fixes: DoctorFixResult[] = [];
  for (const check of before.checks) {
    if (check.status === 'ok') continue;
    const handler = handlers[check.id];
    let attempt: DoctorFixAttempt | null = null;
    if (handler) {
      try {
        attempt = handler(check, ctx);
      } catch (err) {
        attempt = { outcome: 'failed', action: `The repair itself failed to run: ${errText(err)}` };
      }
    }
    if (attempt) {
      fixes.push({ checkId: check.id, label: check.label, outcome: attempt.outcome, problem: check.detail, action: attempt.action });
    } else if (handler) {
      fixes.push({
        checkId: check.id,
        label: check.label,
        outcome: 'not-fixable',
        problem: check.detail,
        action:
          'This finding is not one of the safely repairable variants of this check, so nothing was changed.' +
          (check.fix ? ` Suggested fix: ${check.fix}` : ''),
      });
    } else {
      const cls = doctorFixClassification(check.id);
      fixes.push({
        checkId: check.id,
        label: check.label,
        outcome: 'not-fixable',
        problem: check.detail,
        action: cls.rationale + (check.fix ? ` Suggested fix: ${check.fix}` : ''),
      });
    }
  }
  const after = opts.dryRun ? before : await runDoctor(deps);
  return { dryRun: opts.dryRun, before, fixes, after };
}

/** Plain-text rendering of a fix run (server log / debugging; the CLI renders its own). */
export function formatDoctorFixReport(fixReport: DoctorFixReport): string {
  const lines = [formatDoctorReport(fixReport.before), fixReport.dryRun ? 'Repairs (dry run — nothing was changed):' : 'Repairs:'];
  if (fixReport.fixes.length === 0) lines.push('  Nothing to repair — every check was ok.');
  for (const f of fixReport.fixes) {
    const tag =
      f.outcome === 'fixed' ? 'FIXED' : f.outcome === 'would-fix' ? 'WOULD FIX' : f.outcome === 'failed' ? 'FAILED' : 'MANUAL';
    lines.push(`  ${tag.padEnd(9)}  ${f.label} — ${f.action}`);
  }
  if (!fixReport.dryRun) {
    lines.push(
      `After repairs: ${fixReport.after.overall.toUpperCase()} — ${fixReport.after.counts.fail} failing, ${fixReport.after.counts.warn} warning(s), ${fixReport.after.counts.ok} ok.`,
    );
  }
  return lines.join('\n');
}
