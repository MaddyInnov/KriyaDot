// SPDX-License-Identifier: Apache-2.0
/**
 * File checkpoints — pre-write snapshots with rollback for agent file
 * edits (Hachi parity H5).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0) — specifically the
 * `core/checkpoints.py` idea: before the agent overwrites or creates a
 * file, snapshot the prior state to disk; rollback restores the most
 * recent snapshot (or deletes a file that did not exist before).
 * Re-implemented here in KriyaDot's own architecture (SQLite via openDb,
 * content stored as BLOBs beside the other server-side stores); no Hachi
 * code is copied.
 *
 * WHY THIS STORE LIVES OUTSIDE THE AGENT'S REACH
 * ----------------------------------------------
 * An agent that can edit its own undo history has no undo history. The
 * snapshots live in `<dataDir>/file-checkpoints.db` — the data-dir root,
 * beside `skill-history.db` (H3), `user-skills.db`, `mcp-pins.db`. It is
 * NOT inside any bot workspace: agent file tools are confined to their
 * workspace by `confineRealpath`, so no agent tool call can resolve,
 * read, overwrite, or delete the checkpoint database. Only host-side
 * code (the tool factories' pre-write hook, the API routes) touches it.
 *
 * THE SEAM
 * --------
 * Every built-in agent file mutation funnels through three tool
 * factories, and the checkpoint hook sits immediately before the write
 * in each handler:
 *   - `write_file`            (tools/builtin.ts)
 *   - `edit`, `patch`         (tools/coding.ts — patch deletes included)
 *   - `notebook_edit`         (tools/notebook.ts, via an onBeforeWrite hook)
 * The hook is best-effort by design: if snapshotting itself fails (disk
 * full, DB locked past busy_timeout), the write still proceeds and the
 * failure is logged loudly — a broken undo store must not brick every
 * file write in the product. The gap is visible in the log, never silent
 * in the other direction either: an oversized file records a
 * metadata-only checkpoint that SAYS rollback is unavailable (see below).
 *
 * SCOPE BOUNDARIES (honest)
 * -------------------------
 * - Built-in agent file tools only. MCP tools, external/programmatic
 *   writers, `run_command` shell writes, git operations, and PC-access
 *   writes outside the workspace are NOT checkpointed — they do not pass
 *   through this seam.
 * - Human edits through the web UI do not pass through the agent tool
 *   seam and are NOT checkpointed; H5 is agent-edit protection.
 * - DELETES: the workspace trash (apps/api workspace-trash.ts) already
 *   covers UI deletes with restore. Agent deletes via `patch` DO pass
 *   through this seam and get a full bytes checkpoint; there is no other
 *   built-in agent delete-file tool. The two mechanisms compose: trash
 *   for human deletes, checkpoints for agent mutations.
 *
 * RETENTION POLICY (bounded storage — concrete defaults)
 * ------------------------------------------------------
 *   - Per-file snapshot cap: 1 MiB (1,048,576 bytes). A larger file gets
 *     a METADATA-ONLY checkpoint (path, size, sha256, mtime recorded;
 *     content NULL) whose rollback honestly reports "unavailable: file
 *     exceeded the snapshot size cap at checkpoint time".
 *   - Max snapshots per (workspace, path): 50.
 *   - Max total stored content: 64 MiB (67,108,864 bytes).
 *   - Max age: 30 days.
 *   - Pruning floor: a checkpoint younger than 1 hour is NEVER pruned,
 *     even when a cap is exceeded — a burst of edits inside an hour can
 *     temporarily exceed the count/total caps rather than destroying the
 *     undo the user is most likely to reach for. Caps re-assert as the
 *     burst ages past the floor.
 *   Pruning drops OLDEST first and runs after every snapshot insert.
 *   All numbers are constructor-overridable (tests pin small values).
 *
 * ROLLBACK SEMANTICS
 * ------------------
 * - Rolling back checkpoint N first snapshots the CURRENT state of the
 *   file as a new checkpoint with `rollback_of = N` (tool: 'rollback'),
 *   then applies N: bytes checkpoints are written back byte-for-byte;
 *   a "did not exist" checkpoint deletes the file. Undo-of-undo is
 *   therefore just rolling back that newest checkpoint.
 * - Rollback targets are confined: the stored workspace root + relative
 *   path are re-resolved through `confineRealpath` at rollback time, so
 *   a tampered row cannot aim a restore outside its workspace.
 * - Rollback of a metadata-only checkpoint changes nothing on disk and
 *   returns `{ ok: false, reason }` — reported, never faked.
 */

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

// vitest (Vite 5.4.21) cannot statically resolve the `node:sqlite` specifier,
// so load it at runtime via the builtin-module API instead of a top-level import.
import { openDb } from './sqlite.js';
import { confineRealpath } from './confine.js';
import type { DatabaseSync } from 'node:sqlite';
type DatabaseSyncType = DatabaseSync;

/** File name of the checkpoint database inside the data dir. */
export const FILE_CHECKPOINT_DB_FILENAME = 'file-checkpoints.db';

/** Absolute path of the checkpoint database for a data dir. */
export function fileCheckpointDbPath(dataDir: string): string {
  return join(dataDir, FILE_CHECKPOINT_DB_FILENAME);
}

/** What a checkpoint captured about the file's prior state. */
export type CheckpointKind =
  /** File existed and its bytes are stored — rollback restores them. */
  | 'bytes'
  /** File did not exist before the mutation — rollback deletes it. */
  | 'absent'
  /** File existed but exceeded the per-file cap — metadata only, no rollback. */
  | 'metadata-only';

export interface FileCheckpointPolicy {
  /** Per-file snapshot size cap in bytes (default 1 MiB). */
  maxFileBytes: number;
  /** Max snapshots kept per (workspace, path) (default 50). */
  maxPerFile: number;
  /** Max total stored content bytes across all checkpoints (default 64 MiB). */
  maxTotalBytes: number;
  /** Max checkpoint age in ms (default 30 days). */
  maxAgeMs: number;
  /** Pruning floor in ms: younger checkpoints are never pruned (default 1 hour). */
  minAgeMs: number;
}

export const DEFAULT_CHECKPOINT_POLICY: FileCheckpointPolicy = {
  maxFileBytes: 1_048_576,
  maxPerFile: 50,
  maxTotalBytes: 67_108_864,
  maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
  minAgeMs: 60 * 60 * 1_000,
};

export interface FileCheckpointEntry {
  /** Global monotonic id (1-based). */
  id: number;
  /** Realpath of the workspace root the file belongs to. */
  workspaceRoot: string;
  /** Path relative to the workspace root, '/'-separated. */
  relPath: string;
  /** UTC ISO-8601 timestamp of the snapshot. */
  createdAt: string;
  /** Epoch ms of the snapshot (pruning + ordering). */
  createdMs: number;
  sessionId?: string;
  botId?: string;
  /** Tool that was about to mutate the file ('write_file', 'edit', …; 'rollback' for rollback snapshots). */
  tool: string;
  kind: CheckpointKind;
  /** Prior file size in bytes; null for an 'absent' checkpoint. */
  size: number | null;
  /** sha256 (hex) of the prior bytes; null for 'absent' / unreadable. */
  sha256: string | null;
  /** Prior file mtime (epoch ms); null for 'absent'. */
  mtimeMs: number | null;
  /** When this checkpoint was taken by a rollback: the checkpoint id it undid. */
  rollbackOf: number | null;
  /** Prior bytes — only on entries fetched via get()/rollback internals, never in list views. */
  content?: Buffer;
}

export interface SnapshotMeta {
  tool: string;
  sessionId?: string;
  botId?: string;
  rollbackOf?: number;
}

export interface RollbackResult {
  ok: boolean;
  /** The checkpoint that was rolled back to. */
  restoredId: number;
  /** The new checkpoint capturing the state the rollback overwrote (undo-of-undo target). */
  preRollbackCheckpointId: number;
  /** What the rollback did on disk. */
  action: 'restored-bytes' | 'deleted-file' | 'none';
  /** Present when ok is false: why rollback could not restore bytes. */
  reason?: string;
  workspaceRoot: string;
  relPath: string;
}

interface CheckpointRow {
  id: number;
  workspace_root: string;
  rel_path: string;
  created_at: string;
  created_ms: number;
  session_id: string | null;
  bot_id: string | null;
  tool: string;
  kind: CheckpointKind;
  size: number | null;
  sha256: string | null;
  mtime_ms: number | null;
  rollback_of: number | null;
  content: Buffer | null;
}

/** Canonical workspace-root key: realpath when the root exists, else resolved. */
export function canonicalWorkspaceRoot(workspaceRoot: string): string {
  const abs = resolve(workspaceRoot);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/** '/'-separated path of `absPath` relative to `root`; throws when outside. */
function relTo(root: string, absPath: string): string {
  const rel = relative(root, resolve(absPath));
  if (rel === '' || rel.startsWith('..' + sep) || rel === '..' || resolve(absPath) === root) {
    throw new Error(`checkpoint: path "${absPath}" is not a file inside workspace "${root}"`);
  }
  return rel.split(sep).join('/');
}

/**
 * Disk-backed checkpoint store. One instance per process/data dir; the
 * tool factories hold it as the pre-write hook target and the API routes
 * hold it for list/rollback. All methods are synchronous (node:sqlite),
 * matching the sync file tools they guard.
 */
export class FileCheckpointStore {
  private readonly db: DatabaseSyncType;
  /** Absolute path of the backing database file (for location assertions). */
  readonly dbPath: string;
  readonly policy: FileCheckpointPolicy;
  private readonly now: () => number;

  constructor(
    dataDir: string,
    opts: { policy?: Partial<FileCheckpointPolicy>; now?: () => number } = {},
  ) {
    this.dbPath = fileCheckpointDbPath(dataDir);
    this.db = openDb(this.dbPath);
    this.policy = { ...DEFAULT_CHECKPOINT_POLICY, ...(opts.policy ?? {}) };
    this.now = opts.now ?? (() => Date.now());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS file_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_root TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        session_id TEXT,
        bot_id TEXT,
        tool TEXT NOT NULL,
        kind TEXT NOT NULL,
        size INTEGER,
        sha256 TEXT,
        mtime_ms REAL,
        rollback_of INTEGER,
        content BLOB
      );
      CREATE INDEX IF NOT EXISTS idx_file_checkpoints_file
        ON file_checkpoints(workspace_root, rel_path, id);
      CREATE INDEX IF NOT EXISTS idx_file_checkpoints_created
        ON file_checkpoints(created_ms);
    `);
  }

  close(): void {
    this.db.close();
  }

  private rowToEntry(row: CheckpointRow, withContent: boolean): FileCheckpointEntry {
    const entry: FileCheckpointEntry = {
      id: row.id,
      workspaceRoot: row.workspace_root,
      relPath: row.rel_path,
      createdAt: row.created_at,
      createdMs: row.created_ms,
      tool: row.tool,
      kind: row.kind,
      size: row.size,
      sha256: row.sha256,
      mtimeMs: row.mtime_ms,
      rollbackOf: row.rollback_of,
    };
    if (row.session_id !== null) entry.sessionId = row.session_id;
    if (row.bot_id !== null) entry.botId = row.bot_id;
    if (withContent && row.content !== null) entry.content = Buffer.from(row.content);
    return entry;
  }

  /**
   * Snapshot the CURRENT state of `absPath` (which must live inside
   * `workspaceRoot`) before a mutation lands. Returns the stored entry.
   * Prunes afterwards per the retention policy.
   */
  snapshotPath(workspaceRoot: string, absPath: string, meta: SnapshotMeta): FileCheckpointEntry {
    const root = canonicalWorkspaceRoot(workspaceRoot);
    const relPath = relTo(root, absPath);
    const createdMs = this.now();
    let kind: CheckpointKind;
    let size: number | null = null;
    let sha256: string | null = null;
    let mtimeMs: number | null = null;
    let content: Buffer | null = null;
    if (!existsSync(absPath)) {
      kind = 'absent';
    } else {
      const st = statSync(absPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
      if (!st.isFile()) {
        // A directory (or special file) sits at the target: the write
        // below will fail on its own; record metadata-only so the trail
        // still shows the agent attempted the mutation.
        kind = 'metadata-only';
      } else if (st.size > this.policy.maxFileBytes) {
        kind = 'metadata-only';
        sha256 = createHash('sha256').update(readFileSync(absPath)).digest('hex');
      } else {
        kind = 'bytes';
        content = readFileSync(absPath);
        sha256 = createHash('sha256').update(content).digest('hex');
      }
    }
    const row = this.db
      .prepare(
        `INSERT INTO file_checkpoints
           (workspace_root, rel_path, created_at, created_ms, session_id, bot_id, tool, kind, size, sha256, mtime_ms, rollback_of, content)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(
        root,
        relPath,
        new Date(createdMs).toISOString(),
        createdMs,
        meta.sessionId ?? null,
        meta.botId ?? null,
        meta.tool,
        kind,
        size,
        sha256,
        mtimeMs,
        meta.rollbackOf ?? null,
        content,
      ) as unknown as CheckpointRow;
    const entry = this.rowToEntry(row, false);
    this.prune();
    return entry;
  }

  /** All checkpoints for one file, newest first (metadata only, no content). */
  listForFile(workspaceRoot: string, relPath: string, limit = 200): FileCheckpointEntry[] {
    const root = canonicalWorkspaceRoot(workspaceRoot);
    const rel = relPath.split(sep).join('/');
    const rows = this.db
      .prepare(
        'SELECT * FROM file_checkpoints WHERE workspace_root = ? AND rel_path = ? ORDER BY id DESC LIMIT ?',
      )
      .all(root, rel, limit) as unknown as CheckpointRow[];
    return rows.map((r) => this.rowToEntry(r, false));
  }

  /** Most recent checkpoints in a workspace (or all workspaces), newest first. */
  listRecent(opts: { workspaceRoot?: string; limit?: number } = {}): FileCheckpointEntry[] {
    const limit = opts.limit ?? 100;
    const rows = (
      opts.workspaceRoot
        ? this.db
            .prepare('SELECT * FROM file_checkpoints WHERE workspace_root = ? ORDER BY id DESC LIMIT ?')
            .all(canonicalWorkspaceRoot(opts.workspaceRoot), limit)
        : this.db.prepare('SELECT * FROM file_checkpoints ORDER BY id DESC LIMIT ?').all(limit)
    ) as unknown as CheckpointRow[];
    return rows.map((r) => this.rowToEntry(r, false));
  }

  /** One checkpoint by id, WITH its stored bytes (rollback/detail use). */
  get(id: number): FileCheckpointEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM file_checkpoints WHERE id = ?')
      .get(id) as CheckpointRow | undefined;
    return row ? this.rowToEntry(row, true) : undefined;
  }

  /** Newest checkpoint for a file, or undefined when none exists. */
  latestForFile(workspaceRoot: string, relPath: string): FileCheckpointEntry | undefined {
    const list = this.listForFile(workspaceRoot, relPath, 1);
    return list[0];
  }

  /** Totals for diagnostics/retention tests. */
  stats(): { count: number; contentBytes: number } {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(content)), 0) AS bytes FROM file_checkpoints',
      )
      .get() as { n: number; bytes: number };
    return { count: row.n, contentBytes: row.bytes };
  }

  /**
   * Roll back to checkpoint `id`: snapshot the current state first (so
   * the rollback itself is undoable), then restore the checkpoint's
   * prior state. Throws when the checkpoint does not exist; returns
   * `{ ok: false, reason }` when the checkpoint is metadata-only.
   */
  rollback(id: number, meta: { sessionId?: string; botId?: string } = {}): RollbackResult {
    const target = this.get(id);
    if (!target) throw new Error(`checkpoint ${id} not found`);
    // Re-confine at rollback time: the restore target is derived from the
    // stored root + rel path and must still resolve inside that root.
    const abs = confineRealpath(target.workspaceRoot, target.relPath);
    const pre = this.snapshotPath(target.workspaceRoot, abs, {
      tool: 'rollback',
      sessionId: meta.sessionId,
      botId: meta.botId,
      rollbackOf: id,
    });
    const base: RollbackResult = {
      ok: true,
      restoredId: id,
      preRollbackCheckpointId: pre.id,
      action: 'none',
      workspaceRoot: target.workspaceRoot,
      relPath: target.relPath,
    };
    if (target.kind === 'metadata-only') {
      return {
        ...base,
        ok: false,
        reason:
          `rollback unavailable: this checkpoint is metadata-only because the file ` +
          `(${target.size ?? '?'} bytes) exceeded the ${this.policy.maxFileBytes}-byte snapshot ` +
          `size cap when it was taken. The file was not changed.`,
      };
    }
    if (target.kind === 'absent') {
      if (existsSync(abs)) unlinkSync(abs);
      return { ...base, action: 'deleted-file' };
    }
    // kind === 'bytes'
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, target.content ?? Buffer.alloc(0));
    return { ...base, action: 'restored-bytes' };
  }

  /** Roll back the newest checkpoint for a file. Throws when none exists. */
  rollbackLatest(
    workspaceRoot: string,
    relPath: string,
    meta: { sessionId?: string; botId?: string } = {},
  ): RollbackResult {
    const latest = this.latestForFile(workspaceRoot, relPath);
    if (!latest) {
      throw new Error(`no checkpoints recorded for "${relPath}" in this workspace`);
    }
    return this.rollback(latest.id, meta);
  }

  /**
   * Enforce the retention policy. Oldest first; a checkpoint younger
   * than the floor (`minAgeMs`) is never deleted. Returns how many rows
   * were dropped. Called automatically after every snapshot; also safe
   * to call on a schedule.
   */
  prune(): { pruned: number } {
    const nowMs = this.now();
    const floorMs = nowMs - this.policy.minAgeMs;
    let pruned = 0;
    const drop = (ids: number[]): void => {
      for (const id of ids) {
        this.db.prepare('DELETE FROM file_checkpoints WHERE id = ?').run(id);
        pruned += 1;
      }
    };
    const prunableIds = (sql: string, ...params: unknown[]): number[] =>
      (this.db.prepare(sql).all(...(params as never[])) as unknown as Array<{ id: number }>).map(
        (r) => r.id,
      );

    // 1) Age: anything past maxAge (the floor guard is belt-and-braces —
    //    maxAge is expected to exceed minAge, but a configured maxAge
    //    below the floor must still not eat young checkpoints).
    drop(
      prunableIds(
        'SELECT id FROM file_checkpoints WHERE created_ms < ? AND created_ms <= ? ORDER BY created_ms ASC, id ASC',
        nowMs - this.policy.maxAgeMs,
        floorMs,
      ),
    );

    // 2) Per-file count: keep the newest maxPerFile per (root, path);
    //    overflow candidates still respect the floor.
    const groups = this.db
      .prepare(
        'SELECT workspace_root, rel_path, COUNT(*) AS n FROM file_checkpoints GROUP BY workspace_root, rel_path HAVING n > ?',
      )
      .all(this.policy.maxPerFile) as unknown as Array<{
      workspace_root: string;
      rel_path: string;
      n: number;
    }>;
    for (const g of groups) {
      const excess = g.n - this.policy.maxPerFile;
      drop(
        prunableIds(
          'SELECT id FROM file_checkpoints WHERE workspace_root = ? AND rel_path = ? AND created_ms <= ? ORDER BY id ASC LIMIT ?',
          g.workspace_root,
          g.rel_path,
          floorMs,
          excess,
        ),
      );
    }

    // 3) Total stored content: drop oldest (floor-respecting) until under.
    for (;;) {
      const { contentBytes } = this.stats();
      if (contentBytes <= this.policy.maxTotalBytes) break;
      const oldest = prunableIds(
        'SELECT id FROM file_checkpoints WHERE created_ms <= ? AND content IS NOT NULL ORDER BY created_ms ASC, id ASC LIMIT 1',
        floorMs,
      );
      if (oldest.length === 0) break; // everything left is younger than the floor
      drop(oldest);
    }
    return { pruned };
  }
}

/**
 * The pre-write hook the tool factories call. Best-effort: a snapshot
 * failure is logged and swallowed so it can never block the agent's
 * write (see the module header for the reasoning). Returns the entry
 * when a snapshot was taken.
 */
export function checkpointBeforeWrite(
  store: FileCheckpointStore | undefined,
  input: { workspaceRoot: string; absPath: string } & SnapshotMeta,
): FileCheckpointEntry | undefined {
  if (!store) return undefined;
  try {
    return store.snapshotPath(input.workspaceRoot, input.absPath, {
      tool: input.tool,
      sessionId: input.sessionId,
      botId: input.botId,
    });
  } catch (err) {
    console.warn(
      `[file-checkpoints] snapshot failed for ${input.absPath} (${input.tool}): ` +
        `${err instanceof Error ? err.message : String(err)} — write proceeding without a checkpoint`,
    );
    return undefined;
  }
}

/** Serialize an entry for API list/detail responses (never includes content bytes). */
export function serializeCheckpoint(entry: FileCheckpointEntry): Record<string, unknown> {
  return {
    id: entry.id,
    workspaceRoot: entry.workspaceRoot,
    path: entry.relPath,
    createdAt: entry.createdAt,
    tool: entry.tool,
    kind: entry.kind,
    size: entry.size,
    sha256: entry.sha256,
    mtimeMs: entry.mtimeMs,
    rollbackOf: entry.rollbackOf,
    ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
    ...(entry.botId ? { botId: entry.botId } : {}),
    rollbackAvailable: entry.kind !== 'metadata-only',
  };
}
