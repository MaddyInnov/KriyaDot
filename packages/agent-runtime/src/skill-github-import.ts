// SPDX-License-Identifier: Apache-2.0
// Import a skill from a GitHub repository folder (OpenMausBot update
// delta D4; upstream v0.1.167 "Bots can import a skill from GitHub" and
// v0.1.190 "Import a skill from a folder").
//
// What it does: resolve a github.com URL (repo root, or /tree/<ref>/
// <path> pointing at a folder — or directly at a SKILL.md), walk the
// repo tree via the GitHub API, fetch the SKILL.md blob, parse its
// frontmatter with the house parser (gray-matter, the same one the
// SkillLoader uses), and install it through UserSkillStore.createSkill
// with source 'imported'. Installing through the store means the import
// inherits every existing guarantee for free: the skill starts DISABLED
// (a human enables it), H1 lint/dense generation runs at save, H3
// append-only version history records the import, and H4 assertions
// declared in the frontmatter are carried over (validated through
// parseSkillAssertions).
//
// Honest limits, reported in the result rather than hidden:
// - KriyaDot skills are single-file (SKILL.md). Sibling files in the
//   source folder (scripts, references) are NOT imported; their paths
//   are listed in `skippedFiles` so the user can see exactly what did
//   not come across.
// - Only public repos over the unauthenticated API by default; an
//   optional token raises rate limits. No git binary is involved.
//
// All network access goes through an injectable fetch so tests are
// hermetic and never touch the network (zero paid usage; the GitHub API
// is free).

import matter from 'gray-matter';
import { parseSkillAssertions } from './skill-assertions.js';
import type { UserSkillRecord, UserSkillStore } from './user-skills.js';

export interface GitHubSkillRef {
  owner: string;
  repo: string;
  /** Branch/tag/sha from /tree/<ref>/...; undefined → the repo default branch. */
  ref?: string;
  /** Folder path inside the repo ('' = repo root). */
  path: string;
}

export type SkillFetchFn = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

export interface GitHubSkillImportResult {
  record: UserSkillRecord;
  sourceUrl: string;
  /** Repo path of the imported SKILL.md. */
  skillPath: string;
  /** Sibling files in the source folder that were not imported (single-file skills). */
  skippedFiles: string[];
  /** Non-fatal notes (dropped malformed assertions, name fallback, ...). */
  warnings: string[];
}

export const GITHUB_IMPORT_MAX_TREE_ENTRIES = 4000;
export const GITHUB_IMPORT_MAX_SKILL_BYTES = 256 * 1024;

const OWNER_REPO = /^[A-Za-z0-9_.-]+$/;

/**
 * Parse a github.com URL into a skill ref. Accepts:
 *   https://github.com/<owner>/<repo>
 *   https://github.com/<owner>/<repo>/tree/<ref>/<folder...>
 *   https://github.com/<owner>/<repo>/blob/<ref>/<...>/SKILL.md
 * Anything else (non-GitHub host, SSH form, extra segments) throws.
 */
export function parseGitHubSkillUrl(input: string): GitHubSkillRef {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('skill import: not a valid URL');
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com') {
    throw new Error('skill import: only https://github.com URLs are supported');
  }
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts.length < 2 || !OWNER_REPO.test(parts[0] ?? '') || !OWNER_REPO.test(parts[1] ?? '')) {
    throw new Error('skill import: URL must look like https://github.com/<owner>/<repo>[/tree/<ref>/<folder>]');
  }
  const [owner, repo] = parts as [string, string];
  if (parts.length === 2) return { owner, repo, path: '' };
  const kind = parts[2];
  if ((kind !== 'tree' && kind !== 'blob') || parts.length < 4) {
    throw new Error('skill import: only /tree/<ref>/<folder> or /blob/<ref>/<...>/SKILL.md URLs are supported');
  }
  const ref = parts[3] as string;
  const rest = parts.slice(4).join('/');
  if (kind === 'blob') {
    if (!rest.endsWith('SKILL.md')) {
      throw new Error('skill import: a /blob/ URL must point at a SKILL.md file');
    }
    return { owner, repo, ref, path: rest };
  }
  return { owner, repo, ref, path: rest };
}

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

async function ghJson(fetchFn: SkillFetchFn, url: string, token: string | undefined): Promise<unknown> {
  const res = await fetchFn(url, {
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'kriyadot-skill-import',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    throw new Error(`skill import: GitHub API returned ${res.status} for ${url.replace('https://api.github.com', '')}`);
  }
  return res.json();
}

/**
 * Fetch + install a skill from GitHub. Throws (with a user-readable
 * message) on any failure — nothing is installed on a partial import.
 */
export async function importSkillFromGitHub(opts: {
  url: string;
  store: UserSkillStore;
  fetchFn?: SkillFetchFn;
  token?: string;
  scope?: import('./user-skills.js').SkillScope;
}): Promise<GitHubSkillImportResult> {
  const fetchFn: SkillFetchFn = opts.fetchFn ?? ((u, init) => fetch(u, init) as ReturnType<SkillFetchFn>);
  const ref = parseGitHubSkillUrl(opts.url);
  const warnings: string[] = [];
  const api = `https://api.github.com/repos/${ref.owner}/${ref.repo}`;

  let branch = ref.ref;
  if (!branch) {
    const repoInfo = (await ghJson(fetchFn, api, opts.token)) as { default_branch?: unknown };
    branch = typeof repoInfo.default_branch === 'string' && repoInfo.default_branch ? repoInfo.default_branch : 'main';
  }

  const treeResp = (await ghJson(fetchFn, `${api}/git/trees/${encodeURIComponent(branch)}?recursive=1`, opts.token)) as {
    tree?: unknown;
    truncated?: unknown;
  };
  const entries: TreeEntry[] = Array.isArray(treeResp.tree)
    ? (treeResp.tree as TreeEntry[]).filter((e) => e && typeof e.path === 'string' && typeof e.sha === 'string')
    : [];
  if (entries.length === 0) throw new Error('skill import: repository tree is empty or unreadable');
  if (entries.length > GITHUB_IMPORT_MAX_TREE_ENTRIES) {
    throw new Error(`skill import: repository tree too large (${entries.length} entries)`);
  }
  if (treeResp.truncated === true) warnings.push('GitHub truncated the tree listing; a deeply nested SKILL.md may have been missed.');

  // Locate SKILL.md: an explicit file path wins; an explicit folder
  // looks inside itself; otherwise the shallowest SKILL.md in the repo.
  const blobs = entries.filter((e) => e.type === 'blob' && (e.path === 'SKILL.md' || e.path.endsWith('/SKILL.md')));
  let skillEntry: TreeEntry | undefined;
  if (ref.path.endsWith('SKILL.md')) {
    skillEntry = blobs.find((e) => e.path === ref.path);
  } else if (ref.path) {
    skillEntry = blobs.find((e) => e.path === `${ref.path}/SKILL.md`);
  } else {
    skillEntry = [...blobs].sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0];
  }
  if (!skillEntry) {
    throw new Error(
      ref.path
        ? `skill import: no SKILL.md found at "${ref.path}" in ${ref.owner}/${ref.repo}`
        : `skill import: no SKILL.md found anywhere in ${ref.owner}/${ref.repo}`,
    );
  }
  if ((skillEntry.size ?? 0) > GITHUB_IMPORT_MAX_SKILL_BYTES) {
    throw new Error(`skill import: SKILL.md exceeds ${GITHUB_IMPORT_MAX_SKILL_BYTES} bytes`);
  }

  const blob = (await ghJson(fetchFn, `${api}/git/blobs/${skillEntry.sha}`, opts.token)) as {
    content?: unknown;
    encoding?: unknown;
  };
  if (typeof blob.content !== 'string' || blob.encoding !== 'base64') {
    throw new Error('skill import: unexpected blob encoding from GitHub');
  }
  const raw = Buffer.from(blob.content, 'base64').toString('utf8');
  if (Buffer.byteLength(raw, 'utf8') > GITHUB_IMPORT_MAX_SKILL_BYTES) {
    throw new Error(`skill import: SKILL.md exceeds ${GITHUB_IMPORT_MAX_SKILL_BYTES} bytes`);
  }

  const parsed = matter(raw);
  const data = (parsed.data ?? {}) as Record<string, unknown>;
  const folderName = skillEntry.path.includes('/') ? skillEntry.path.split('/').slice(-2, -1)[0] : undefined;
  const name =
    typeof data.name === 'string' && data.name.trim() ? data.name.trim() : folderName ?? ref.repo;
  if (typeof data.name !== 'string' || !data.name.trim()) {
    warnings.push(`SKILL.md declares no name; fell back to "${name}".`);
  }
  const description =
    typeof data.description === 'string' && data.description.trim()
      ? data.description.trim()
      : `Imported from ${opts.url}`;
  const version = typeof data.version === 'string' && data.version.trim() ? data.version.trim() : undefined;
  const { assertions, warnings: assertionWarnings } = parseSkillAssertions(data.assertions);
  for (const w of assertionWarnings) warnings.push(`assertion dropped: ${w}`);

  const skillDir = skillEntry.path.includes('/') ? skillEntry.path.slice(0, -'/SKILL.md'.length) : '';
  const skippedFiles = entries
    .filter((e) => e.type === 'blob' && e.path !== skillEntry.path && (skillDir === '' ? !e.path.includes('/') : e.path.startsWith(`${skillDir}/`)))
    .map((e) => e.path);

  const record = opts.store.createSkill({
    name,
    description,
    instructions: parsed.content.trim(),
    ...(version ? { version } : {}),
    ...(assertions.length > 0 ? { assertions } : {}),
    ...(opts.scope ? { scope: opts.scope } : {}),
    source: 'imported',
    changelog: `Imported from ${opts.url} (${skillEntry.path})`,
  });

  return { record, sourceUrl: opts.url, skillPath: skillEntry.path, skippedFiles, warnings };
}
