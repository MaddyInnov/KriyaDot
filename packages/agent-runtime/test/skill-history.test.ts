// SPDX-License-Identifier: Apache-2.0
// Tests for tamper-proof skill version history (Hachi parity H3):
// append-only store, semver + changelog on every write through
// UserSkillStore, human-edit conflict rule for agent writes, rollback as
// a new version, lazy baselines for seed/imported skills, and the store
// living outside every agent-reachable path.

import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SkillHistoryStore,
  bumpPatch,
  bumpSemver,
  parseSemver,
  skillHistoryDbPath,
  summarizeContentDiff,
} from '../src/skill-history.js';
import {
  SkillConflictError,
  UserSkillStore,
  createSkillAuthoringTools,
} from '../src/user-skills.js';
import { SkillLoader } from '../src/skills.js';
import { confineRealpath } from '../src/confine.js';
import type { ToolContext } from '../src/types.js';

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

function makeWorld(): {
  store: UserSkillStore;
  history: SkillHistoryStore;
  dir: string;
  dataDir: string;
  skillsDir: string;
  seedDir: string;
} {
  const dir = mkdtempSync(join(tmpdir(), 'skill-history-'));
  const dataDir = join(dir, 'data');
  const skillsDir = join(dataDir, 'skills');
  const seedDir = join(dir, 'seed-skills');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(seedDir, { recursive: true });
  const store = new UserSkillStore(dataDir, skillsDir, { seedSkillsDir: seedDir });
  return { store, history: store.history, dir, dataDir, skillsDir, seedDir };
}

const ctx = { sessionId: 's1', botId: 'bot-a' } as ToolContext;

describe('SkillHistoryStore (unit)', () => {
  it('appends monotonic per-skill seqs with correct sha256 and full content', () => {
    const { history, dataDir } = makeWorld();
    const a1 = history.append({ skillName: 'alpha', version: '1.0.0', author: 'human', content: 'one', changelog: 'c1' });
    const a2 = history.append({ skillName: 'alpha', version: '1.0.1', author: 'agent', content: 'two', changelog: 'c2' });
    const b1 = history.append({ skillName: 'beta', version: '1.0.0', author: 'import', content: 'x', changelog: 'c' });
    expect([a1.seq, a2.seq, b1.seq]).toEqual([1, 2, 1]);
    expect(a1.sha256).toBe(sha('one'));
    expect(a2.sha256).toBe(sha('two'));
    expect(history.list('alpha').map((e) => e.content)).toEqual(['one', 'two']);
    expect(history.latest('alpha')?.version).toBe('1.0.1');
    expect(history.get('alpha', 1)?.changelog).toBe('c1');
    expect(history.count('alpha')).toBe(2);
    expect(history.hasHistory('beta')).toBe(true);
    expect(history.hasHistory('nope')).toBe(false);
    expect(existsSync(join(dataDir, 'skill-history.db'))).toBe(true);
    history.close();
  });

  it('is append-only by construction: the surface has no update/delete methods', () => {
    const methods = Object.getOwnPropertyNames(SkillHistoryStore.prototype);
    for (const m of methods) {
      expect(m).not.toMatch(/update|delete|remove|clear|truncate|drop|purge/i);
    }
    expect(methods).toContain('append');
  });

  it('lives at the data-dir root — outside the skills tree and outside any workspace', () => {
    const { history, dir, dataDir, skillsDir } = makeWorld();
    expect(history.dbPath).toBe(skillHistoryDbPath(dataDir));
    expect(history.dbPath.startsWith(skillsDir)).toBe(false);
    // The agent file tools are confined to a bot workspace via
    // confineRealpath; resolving the history DB from a workspace must fail.
    const workspace = join(dir, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const rel = relative(workspace, history.dbPath);
    expect(() => confineRealpath(workspace, rel)).toThrow(/escapes workspace/);
    history.close();
  });
});

describe('semver helpers', () => {
  it('bumps deterministically', () => {
    expect(bumpPatch('1.2.3')).toBe('1.2.4');
    expect(bumpSemver('1.2.3', 'minor')).toBe('1.3.0');
    expect(bumpSemver('1.2.3', 'major')).toBe('2.0.0');
    expect(bumpPatch('0.0.9')).toBe('0.0.10');
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseSemver('not-semver')).toBeNull();
  });

  it('summarizeContentDiff reports only measurable facts', () => {
    const s = summarizeContentDiff('a\nb\n', 'a\nc\n');
    expect(s).toContain('1 line(s) added');
    expect(s).toContain('1 line(s) removed');
    expect(summarizeContentDiff('same', 'same')).toContain('No content change');
  });
});

describe('writes through UserSkillStore are versioned', () => {
  it('(a) agent create_skill + agent edit: bumped semver, changelog, correct sha', async () => {
    const { store, history, skillsDir } = makeWorld();
    const [createSkill] = createSkillAuthoringTools({ store });
    const created = (await createSkill!.handler(
      { name: 'agent-skill', description: 'd', instructions: 'step one', changelog: 'First cut of the skill.' },
      ctx,
    )) as { ok: boolean };
    expect(created.ok).toBe(true);

    let entries = store.getSkillHistory('agent-skill');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ version: '1.0.0', author: 'agent', actor: 'bot-a', changelog: 'First cut of the skill.' });
    const fileV1 = readFileSync(join(skillsDir, 'agent-skill', 'SKILL.md'), 'utf8');
    expect(entries[0]!.content).toBe(fileV1);
    expect(entries[0]!.sha256).toBe(sha(fileV1));

    // Agent edit based on the current version → patch bump.
    const rec = store.updateSkill(
      'agent-skill',
      { instructions: 'step one, revised' },
      { author: 'agent', actor: 'bot-a', baseVersion: '1.0.0', changelog: 'Clarified step one.' },
    );
    expect(rec.version).toBe('1.0.1');
    entries = store.getSkillHistory('agent-skill');
    expect(entries).toHaveLength(2);
    const fileV2 = readFileSync(join(skillsDir, 'agent-skill', 'SKILL.md'), 'utf8');
    expect(entries[1]).toMatchObject({ version: '1.0.1', author: 'agent', baseVersion: '1.0.0', changelog: 'Clarified step one.' });
    expect(entries[1]!.content).toBe(fileV2);
    expect(entries[1]!.sha256).toBe(sha(fileV2));
    // The earlier entry is untouched.
    expect(entries[0]!.content).toBe(fileV1);
    history.close();
  });

  it('generates a factual changelog when the caller supplies none (never blocks)', () => {
    const { store } = makeWorld();
    store.createSkill({ name: 'gen-log', description: 'd', instructions: 'body', source: 'manual' });
    store.updateSkill('gen-log', { instructions: 'body\nmore' });
    const entries = store.getSkillHistory('gen-log');
    expect(entries[0]!.changelog).toContain('Initial version v1.0.0');
    expect(entries[0]!.author).toBe('human');
    expect(entries[1]!.changelog).toContain('Content updated:');
    expect(entries[1]!.version).toBe('1.0.1');
    store.close();
  });

  it('honours an explicit version instead of auto-bumping', () => {
    const { store } = makeWorld();
    store.createSkill({ name: 'explicit-v', description: 'd', instructions: 'body', source: 'manual' });
    const rec = store.updateSkill('explicit-v', { instructions: 'body2', version: '2.0.0' });
    expect(rec.version).toBe('2.0.0');
    expect(store.getSkillHistory('explicit-v')[1]).toMatchObject({ version: '2.0.0', author: 'human' });
    store.close();
  });

  it('learn_skill materialization records the proposal as an agent version', () => {
    const { store } = makeWorld();
    store.createProposal({
      name: 'learned-one',
      description: 'd',
      instructions: 'learned body',
      observedPattern: 'did x then y',
      source: 'learned',
      createdByBot: 'bot-a',
    });
    // Drafts are inert proposals — no version until materialized.
    expect(store.history.hasHistory('learned-one')).toBe(false);
    store.materializeProposal('learned-one', 'user');
    const entries = store.getSkillHistory('learned-one');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ version: '1.0.0', author: 'agent', actor: 'bot-a' });
    expect(entries[0]!.content).toContain('learned body');
    store.close();
  });

  it('(b) history survives skill deletion and later writes never mutate prior entries', () => {
    const { store } = makeWorld();
    store.createSkill({ name: 'ephemeral', description: 'd', instructions: 'v1 body', source: 'manual' });
    store.updateSkill('ephemeral', { instructions: 'v2 body' });
    const snapshot = store.getSkillHistory('ephemeral').map((e) => ({ ...e }));
    store.updateSkill('ephemeral', { instructions: 'v3 body' });
    store.rollbackSkill('ephemeral', 1);
    const after = store.getSkillHistory('ephemeral');
    expect(after).toHaveLength(4);
    expect(after.slice(0, 2)).toEqual(snapshot);
    store.deleteSkill('ephemeral', 'user');
    // Deleting the skill does NOT delete its history.
    expect(store.history.list('ephemeral')).toHaveLength(4);
    store.close();
  });
});

describe('(e) human-edit conflict rule for agent writes', () => {
  it('refuses an agent write based on an older version than a newer human edit', () => {
    const { store, skillsDir } = makeWorld();
    store.createSkill({ name: 'contested', description: 'd', instructions: 'original', source: 'manual' });
    // Agent edit based on the current (human) version: allowed.
    const r1 = store.updateSkill('contested', { instructions: 'agent tweak' }, { author: 'agent', actor: 'bot-a', baseVersion: '1.0.0' });
    expect(r1.version).toBe('1.0.1');
    // Human edits again → latest is human v1.0.2.
    store.updateSkill('contested', { instructions: 'human fix' });
    const fileBefore = readFileSync(join(skillsDir, 'contested', 'SKILL.md'), 'utf8');
    const histBefore = store.getSkillHistory('contested').length;
    // Agent write based on the stale v1.0.1 → refused, nothing changes.
    expect(() =>
      store.updateSkill('contested', { instructions: 'stale agent overwrite' }, { author: 'agent', actor: 'bot-a', baseVersion: '1.0.1' }),
    ).toThrow(SkillConflictError);
    // Agent write with NO declared base while latest is human → refused too.
    expect(() => store.updateSkill('contested', { instructions: 'unbased' }, { author: 'agent', actor: 'bot-a' })).toThrow(
      SkillConflictError,
    );
    expect(readFileSync(join(skillsDir, 'contested', 'SKILL.md'), 'utf8')).toBe(fileBefore);
    expect(store.getSkillHistory('contested')).toHaveLength(histBefore);
    // Agent write rebased onto the human version → allowed.
    const r2 = store.updateSkill('contested', { instructions: 'rebased agent tweak' }, { author: 'agent', actor: 'bot-a', baseVersion: '1.0.2' });
    expect(r2.version).toBe('1.0.3');
    store.close();
  });

  it('agent-on-agent writes never conflict', () => {
    const { store } = makeWorld();
    store.createSkill({ name: 'agent-owned', description: 'd', instructions: 'one', source: 'agent-created', createdByBot: 'bot-a' });
    const rec = store.updateSkill('agent-owned', { instructions: 'two' }, { author: 'agent', actor: 'bot-a' });
    expect(rec.version).toBe('1.0.1');
    store.close();
  });
});

describe('(d) rollback', () => {
  it('restores prior content as a NEW version and the loader serves it', async () => {
    const { store, skillsDir, seedDir } = makeWorld();
    store.createSkill({ name: 'rollback-me', description: 'd', instructions: 'original instructions', source: 'manual' });
    store.enable('rollback-me', 'user');
    store.updateSkill('rollback-me', { instructions: 'degraded instructions' });
    expect(store.get('rollback-me')?.version).toBe('1.0.1');

    const { record, entry } = store.rollbackSkill('rollback-me', 1);
    expect(record.version).toBe('1.0.2');
    expect(entry).toMatchObject({ version: '1.0.2', author: 'human', rollbackOf: 1 });
    expect(entry.changelog).toContain('Rollback to v1.0.0');
    expect(entry.content).toContain('original instructions');
    expect(entry.content).toContain('version: 1.0.2');
    expect(entry.sha256).toBe(sha(entry.content));

    const entries = store.getSkillHistory('rollback-me');
    expect(entries).toHaveLength(3);
    expect(entries[1]!.content).toContain('degraded instructions'); // the bad version is still in history

    const loader = new SkillLoader(seedDir, { additionalDirs: [skillsDir] });
    const loaded = await loader.load('rollback-me');
    expect(loaded.content).toContain('original instructions');
    store.close();
  });

  it('rejects rollback of unknown skills and unknown seqs', () => {
    const { store } = makeWorld();
    store.createSkill({ name: 'rb-err', description: 'd', instructions: 'x', source: 'manual' });
    expect(() => store.rollbackSkill('rb-err', 99)).toThrow(/no recorded version #99/);
    expect(() => store.rollbackSkill('ghost-skill', 1)).toThrow(/Unknown skill/);
    store.close();
  });
});

describe('lazy baselines for seed / imported / pre-H3 skills', () => {
  it('records an import baseline for an on-disk skill on first history read', () => {
    const { store, skillsDir } = makeWorld();
    // Simulate an imported skill: file on disk, no lifecycle record, no history.
    mkdirSync(join(skillsDir, 'imported-one'), { recursive: true });
    writeFileSync(
      join(skillsDir, 'imported-one', 'SKILL.md'),
      '---\nname: imported-one\ndescription: from a pack\nversion: 2.3.4\n---\nimported body\n',
    );
    const entries = store.getSkillHistory('imported-one');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ version: '2.3.4', author: 'import' });
    expect(entries[0]!.content).toContain('imported body');
    // Second read does not duplicate the baseline.
    expect(store.getSkillHistory('imported-one')).toHaveLength(1);
    store.close();
  });

  it('records a baseline for a seed skill with its declared version', () => {
    const { store, seedDir } = makeWorld();
    mkdirSync(join(seedDir, 'seed-one'), { recursive: true });
    writeFileSync(join(seedDir, 'seed-one', 'SKILL.md'), '---\nname: seed-one\ndescription: seed\nversion: 0.9.0\n---\nseed body\n');
    const entries = store.getSkillHistory('seed-one');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ version: '0.9.0', author: 'import' });
    store.close();
  });

  it('re-baselines a managed skill whose history DB is new (pre-H3 data dir)', () => {
    const { store, dataDir, skillsDir, seedDir } = makeWorld();
    store.createSkill({ name: 'legacy-managed', description: 'd', instructions: 'legacy body', source: 'manual' });
    store.close();
    // Simulate a data dir from before H3: history DB absent.
    rmSync(join(dataDir, 'skill-history.db'), { force: true });
    rmSync(join(dataDir, 'skill-history.db-wal'), { force: true });
    rmSync(join(dataDir, 'skill-history.db-shm'), { force: true });
    const store2 = new UserSkillStore(dataDir, skillsDir, { seedSkillsDir: seedDir });
    const entries = store2.getSkillHistory('legacy-managed');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ version: '1.0.0', author: 'human' });
    expect(entries[0]!.content).toContain('legacy body');
    // And the next edit versions on top of the baseline.
    const rec = store2.updateSkill('legacy-managed', { instructions: 'legacy body v2' });
    expect(rec.version).toBe('1.0.1');
    expect(store2.getSkillHistory('legacy-managed')).toHaveLength(2);
    store2.close();
  });
});
