// SPDX-License-Identifier: Apache-2.0
/**
 * Tamper-proof version history for skills (Hachi parity H3).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0) — specifically the
 * `og_history` idea: every write to a skill appends a version (semver, UTC
 * timestamp, author, sha256, full content snapshot, changelog entry) to an
 * append-only store, and rollback restores an old version as a NEW version
 * instead of rewriting the past. Re-implemented here in KriyaDot's own
 * architecture (SQLite via openDb, beside the other server-side stores);
 * no Hachi code is copied.
 *
 * WHY THIS STORE LIVES OUTSIDE THE AGENT'S REACH
 * ----------------------------------------------
 * An agent that can rewrite its own history has no history. The whole point
 * of this store is to be a trail the agent cannot falsify, so:
 *
 * - The database file is `<dataDir>/skill-history.db` — beside the other
 *   server-side stores (`user-skills.db`, `skill-pins.db`, `mcp-pins.db`)
 *   at the data-dir root. It is NOT inside `<dataDir>/skills/` (the skill
 *   file tree the lifecycle layer writes and the loader reads) and NOT
 *   inside any bot workspace (agent file tools are confined to workspaces
 *   by `confineRealpath`; pc-access reaches only human-granted folders).
 * - No agent tool surface addresses it: `create_skill` / `learn_skill`
 *   never take a path, the file tools cannot resolve outside their
 *   workspace, and this module is only imported by host-side code
 *   (UserSkillStore, API routes).
 * - The store is APPEND-ONLY BY CONSTRUCTION: the class exposes `append`
 *   and read methods only — there is no update, delete, or truncate
 *   method to call, from anywhere. Deleting a skill does not delete its
 *   history. Rollback appends a new version whose content equals the
 *   target's; the target entry is never mutated.
 *
 * SEMVER SEMANTICS (simple, deterministic — no heuristics)
 * ---------------------------------------------------------
 * - Create: the declared version, or `1.0.0`.
 * - Edit with an explicit version: that version (validated as semver).
 * - Edit without an explicit version: PATCH bump (`1.2.3` → `1.2.4`).
 * - Rollback: PATCH bump from the current version; the changelog names
 *   the version it restores.
 * - MINOR/MAJOR bumps happen only when a caller explicitly declares a
 *   version with a higher minor/major. The store never guesses that an
 *   edit is "breaking" — a guessed bump is a fabricated claim.
 *
 * CHANGELOG DISCIPLINE
 * --------------------
 * Every version carries a changelog entry. Callers (agents via the tool
 * input, humans via the API) may supply one; when absent, the store
 * generates a FACTUAL one from the content diff (line/char counts only —
 * see `summarizeContentDiff`). A missing changelog never blocks a write,
 * and a generated one never claims anything about *meaning* — only about
 * measurable change.
 *
 * SEED / IMPORTED SKILLS
 * ----------------------
 * Skills that predate this store (seed skills, package imports, skills
 * written before H3) get a baseline version recorded LAZILY — on first
 * history read, first versioned write, or first rollback — never by a
 * boot-time mass migration. See `UserSkillStore.ensureHistoryBaseline`.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';

// vitest (Vite 5.4.21) cannot statically resolve the `node:sqlite` specifier,
// so load it at runtime via the builtin-module API instead of a top-level import.
import { openDb } from './sqlite.js';
import type { DatabaseSync } from 'node:sqlite';
type DatabaseSyncType = DatabaseSync;

/** Who authored a version. Matches the write paths in user-skills.ts. */
export type SkillHistoryAuthor = 'human' | 'agent' | 'import';

/** File name of the history database inside the data dir. */
export const SKILL_HISTORY_DB_FILENAME = 'skill-history.db';

/** Absolute path of the history database for a data dir. */
export function skillHistoryDbPath(dataDir: string): string {
  return join(dataDir, SKILL_HISTORY_DB_FILENAME);
}

export interface SkillVersionEntry {
  /** Monotonic per-skill sequence (1-based). Never reused, never renumbered. */
  seq: number;
  skillName: string;
  /** Semver of the skill AFTER this version was written. */
  version: string;
  author: SkillHistoryAuthor;
  /** Optional finer-grained actor (bot id, user label) when known. */
  actor?: string;
  /** UTC ISO-8601 timestamp of the write. */
  createdAt: string;
  /** sha256 (hex) of `content`. */
  sha256: string;
  /** Full SKILL.md content snapshot at this version. */
  content: string;
  /** Changelog entry (caller-supplied or factually generated). */
  changelog: string;
  /** The version this write was based on, when the caller declared one. */
  baseVersion?: string;
  /** When this version is a rollback: the seq it restores. */
  rollbackOf?: number;
}

export interface AppendSkillVersionInput {
  skillName: string;
  version: string;
  author: SkillHistoryAuthor;
  actor?: string;
  content: string;
  changelog: string;
  baseVersion?: string;
  rollbackOf?: number;
}

/** sha256 (hex) of a UTF-8 string — the same digest SkillLoader pins. */
export function skillContentSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/** Parse a semver string into numeric parts; null when not plain semver. */
export function parseSemver(version: string): { major: number; minor: number; patch: number } | null {
  const m = SEMVER_RE.exec(version.trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/**
 * Bump a semver version. Deterministic. A non-semver input (should not
 * happen — UserSkillStore validates versions on write) returns the input
 * unchanged for a patch bump so a weird legacy version never crashes a
 * write path; the history entry still records what happened.
 */
export function bumpSemver(version: string, kind: 'major' | 'minor' | 'patch'): string {
  const parsed = parseSemver(version);
  if (!parsed) return kind === 'patch' ? version : '1.0.0';
  if (kind === 'major') return `${parsed.major + 1}.0.0`;
  if (kind === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`;
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

/** The standard auto-bump for an edit that declares no version: patch. */
export function bumpPatch(version: string): string {
  return bumpSemver(version, 'patch');
}

/**
 * Factual changelog summary of a content change: line-level multiset diff
 * counts and character counts ONLY. This deliberately says nothing about
 * what the edit *means* — counts are measurable, meaning would be
 * fabrication. Used when a caller supplies no changelog entry.
 */
export function summarizeContentDiff(before: string, after: string): string {
  if (before === after) return 'No content change (metadata-only write).';
  const countLines = (s: string): Map<string, number> => {
    const map = new Map<string, number>();
    for (const line of s.split('\n')) map.set(line, (map.get(line) ?? 0) + 1);
    return map;
  };
  const b = countLines(before);
  const a = countLines(after);
  let added = 0;
  let removed = 0;
  for (const [line, n] of a) added += Math.max(0, n - (b.get(line) ?? 0));
  for (const [line, n] of b) removed += Math.max(0, n - (a.get(line) ?? 0));
  return (
    `Content updated: ${added} line(s) added, ${removed} line(s) removed; ` +
    `${before.length} → ${after.length} chars.`
  );
}

interface SkillVersionRow {
  seq: number;
  skill_name: string;
  version: string;
  author: string;
  actor: string | null;
  created_at: string;
  sha256: string;
  content: string;
  changelog: string;
  base_version: string | null;
  rollback_of: number | null;
}

/**
 * Append-only SQLite store for skill version history.
 *
 * The public surface is deliberately minimal: `append` + reads + `close`.
 * There is NO method that updates or deletes a row — that absence is the
 * tamper-proofing. (A host operator with raw disk access can of course
 * delete the file itself; the guarantee is against the *agent* and
 * against accidental in-product mutation, same as Hachi's sidecar.)
 */
export class SkillHistoryStore {
  private readonly db: DatabaseSyncType;
  /** Absolute path of the backing database file (for location assertions). */
  readonly dbPath: string;

  constructor(dataDir: string) {
    this.dbPath = skillHistoryDbPath(dataDir);
    this.db = openDb(this.dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS skill_versions (
        seq INTEGER NOT NULL,
        skill_name TEXT NOT NULL,
        version TEXT NOT NULL,
        author TEXT NOT NULL,
        actor TEXT,
        created_at TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        content TEXT NOT NULL,
        changelog TEXT NOT NULL,
        base_version TEXT,
        rollback_of INTEGER,
        PRIMARY KEY (skill_name, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_skill_versions_name ON skill_versions(skill_name, seq);
    `);
  }

  close(): void {
    this.db.close();
  }

  private rowToEntry(row: SkillVersionRow): SkillVersionEntry {
    const entry: SkillVersionEntry = {
      seq: row.seq,
      skillName: row.skill_name,
      version: row.version,
      author: row.author as SkillHistoryAuthor,
      createdAt: row.created_at,
      sha256: row.sha256,
      content: row.content,
      changelog: row.changelog,
    };
    if (row.actor !== null) entry.actor = row.actor;
    if (row.base_version !== null) entry.baseVersion = row.base_version;
    if (row.rollback_of !== null) entry.rollbackOf = row.rollback_of;
    return entry;
  }

  /**
   * Append a new version for a skill. The seq is assigned as
   * max(existing seq for the skill) + 1 inside the same statement, so
   * entries are monotonic per skill even across process restarts.
   * Returns the stored entry (with its seq and computed sha256).
   */
  append(input: AppendSkillVersionInput): SkillVersionEntry {
    const sha256 = skillContentSha256(input.content);
    const createdAt = new Date().toISOString();
    const row = this.db
      .prepare(
        `INSERT INTO skill_versions
           (seq, skill_name, version, author, actor, created_at, sha256, content, changelog, base_version, rollback_of)
         VALUES (
           (SELECT COALESCE(MAX(seq), 0) + 1 FROM skill_versions WHERE skill_name = ?),
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         )
         RETURNING *`,
      )
      .get(
        input.skillName,
        input.skillName,
        input.version,
        input.author,
        input.actor ?? null,
        createdAt,
        sha256,
        input.content,
        input.changelog,
        input.baseVersion ?? null,
        input.rollbackOf ?? null,
      ) as unknown as SkillVersionRow;
    return this.rowToEntry(row);
  }

  /** All versions of a skill, oldest first. Empty when no history exists. */
  list(skillName: string): SkillVersionEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM skill_versions WHERE skill_name = ? ORDER BY seq ASC')
      .all(skillName) as unknown as SkillVersionRow[];
    return rows.map((r) => this.rowToEntry(r));
  }

  /** The newest version of a skill, or undefined when no history exists. */
  latest(skillName: string): SkillVersionEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM skill_versions WHERE skill_name = ? ORDER BY seq DESC LIMIT 1')
      .get(skillName) as SkillVersionRow | undefined;
    return row ? this.rowToEntry(row) : undefined;
  }

  /** One version by seq, or undefined. */
  get(skillName: string, seq: number): SkillVersionEntry | undefined {
    const row = this.db
      .prepare('SELECT * FROM skill_versions WHERE skill_name = ? AND seq = ?')
      .get(skillName, seq) as SkillVersionRow | undefined;
    return row ? this.rowToEntry(row) : undefined;
  }

  /** Number of recorded versions for a skill. */
  count(skillName: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM skill_versions WHERE skill_name = ?')
      .get(skillName) as { n: number };
    return row.n;
  }

  /** True when the skill already has at least one recorded version. */
  hasHistory(skillName: string): boolean {
    return this.count(skillName) > 0;
  }
}
