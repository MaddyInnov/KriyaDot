// SPDX-License-Identifier: Apache-2.0
// D4 (OpenMausBot v0.1.167 + v0.1.190 delta): import a skill from a
// GitHub repo/folder URL. Hermetic — the fetch function is a fixture,
// no network is touched. The installed skill must land through the
// normal store path: starts DISABLED, source 'imported', H4 assertions
// carried, sibling files reported as skipped (single-file skills).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserSkillStore } from '../src/user-skills.js';
import {
  importSkillFromGitHub,
  parseGitHubSkillUrl,
  type SkillFetchFn,
} from '../src/skill-github-import.js';

const SKILL_MD = [
  '---',
  'name: pdf-summarizer',
  'description: Summarize a PDF into bullet points.',
  'version: 1.2.0',
  'assertions:',
  '  - output contains "Summary"',
  '---',
  '',
  'Read the PDF and produce a short summary.',
  '',
].join('\n');

function fixtureFetch(tree: Array<{ path: string; type: string; sha: string; size?: number }>): SkillFetchFn {
  return async (url: string) => {
    const reply = (body: unknown) => ({
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    if (url.endsWith('/repos/acme/skills')) return reply({ default_branch: 'main' });
    if (url.includes('/git/trees/')) return reply({ tree, truncated: false });
    if (url.includes('/git/blobs/sha-skill')) {
      return reply({ content: Buffer.from(SKILL_MD, 'utf8').toString('base64'), encoding: 'base64' });
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => 'not found' };
  };
}

const TREE = [
  { path: 'README.md', type: 'blob', sha: 'sha-readme', size: 10 },
  { path: 'pdf-summarizer', type: 'tree', sha: 'sha-dir' },
  { path: 'pdf-summarizer/SKILL.md', type: 'blob', sha: 'sha-skill', size: 200 },
  { path: 'pdf-summarizer/helper.py', type: 'blob', sha: 'sha-helper', size: 50 },
];

describe('parseGitHubSkillUrl', () => {
  it('parses repo, tree and blob URLs', () => {
    expect(parseGitHubSkillUrl('https://github.com/acme/skills')).toEqual({ owner: 'acme', repo: 'skills', path: '' });
    expect(parseGitHubSkillUrl('https://github.com/acme/skills/tree/dev/pdf-summarizer')).toEqual({
      owner: 'acme', repo: 'skills', ref: 'dev', path: 'pdf-summarizer',
    });
    expect(parseGitHubSkillUrl('https://github.com/acme/skills/blob/main/pdf-summarizer/SKILL.md')).toEqual({
      owner: 'acme', repo: 'skills', ref: 'main', path: 'pdf-summarizer/SKILL.md',
    });
  });

  it('rejects non-GitHub and malformed URLs', () => {
    expect(() => parseGitHubSkillUrl('https://example.com/acme/skills')).toThrow(/only https:\/\/github\.com/);
    expect(() => parseGitHubSkillUrl('https://github.com/acme')).toThrow(/must look like/);
    expect(() => parseGitHubSkillUrl('https://github.com/acme/skills/blob/main/README.md')).toThrow(/must point at a SKILL\.md/);
    expect(() => parseGitHubSkillUrl('not a url')).toThrow(/not a valid URL/);
  });
});

describe('importSkillFromGitHub', () => {
  let dataDir: string;
  let skillsDir: string;
  let store: UserSkillStore;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'skill-gh-data-'));
    skillsDir = mkdtempSync(join(tmpdir(), 'skill-gh-skills-'));
    store = new UserSkillStore(dataDir, skillsDir);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(skillsDir, { recursive: true, force: true });
  });

  it('imports from a folder URL: disabled, imported source, assertions carried, siblings skipped', async () => {
    const result = await importSkillFromGitHub({
      url: 'https://github.com/acme/skills/tree/main/pdf-summarizer',
      store,
      fetchFn: fixtureFetch(TREE),
    });
    expect(result.skillPath).toBe('pdf-summarizer/SKILL.md');
    expect(result.skippedFiles).toEqual(['pdf-summarizer/helper.py']);
    expect(result.record.name).toBe('pdf-summarizer');
    expect(result.record.status).toBe('disabled'); // imported skills start disabled (H1/store rule)
    expect(result.record.source).toBe('imported');
    // Assertions live in the installed SKILL.md frontmatter (H4 storage).
    const raw = readFileSync(store.skillFilePath('pdf-summarizer'), 'utf8');
    expect(raw).toContain('assertions:');
    expect(raw).toContain('output contains');
    expect(store.readSkillFileContent('pdf-summarizer').instructions).toContain('Read the PDF');
  });

  it('imports from a bare repo URL via the default branch + shallowest SKILL.md', async () => {
    const result = await importSkillFromGitHub({
      url: 'https://github.com/acme/skills',
      store,
      fetchFn: fixtureFetch(TREE),
    });
    expect(result.record.name).toBe('pdf-summarizer');
    expect(result.sourceUrl).toBe('https://github.com/acme/skills');
  });

  it('fails loudly when the repo has no SKILL.md', async () => {
    await expect(
      importSkillFromGitHub({
        url: 'https://github.com/acme/skills',
        store,
        fetchFn: fixtureFetch([{ path: 'README.md', type: 'blob', sha: 'sha-readme', size: 10 }]),
      }),
    ).rejects.toThrow(/no SKILL\.md found/);
    expect(store.list()).toHaveLength(0);
  });
});
