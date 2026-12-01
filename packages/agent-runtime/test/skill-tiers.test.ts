// SPDX-License-Identifier: Apache-2.0
// Tests for H1 tiered skill-content retrieval (Hachi parity):
//  (a) index tier: generated records + the prompt surface is measurably
//      cheaper than the old name+description summary lines
//  (b) dense tier: deterministic generation, generated at skill-save
//      time through the H3-versioned UserSkillStore write paths, within
//      budget, lazily generated for pre-H1 skills
//  (c) full/node tier: section loads return only the section, pin the
//      whole document, and still evaluate H4 assertions
//  (d) retrieval flow: BM25 ranking + search_skills / read_skill tiers
//  (e) lint: shipped library passes; fixtures missing dense / over
//      budget / malformed fail as errors
//  (f) benchmark gate: savings on the real shipped library stay above
//      the floor, and the gate computation actually fails on a
//      regressed fixture corpus

import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SkillLoader, SkillPinStore, createSkillTools } from '../src/skills.js';
import { UserSkillStore } from '../src/user-skills.js';
import { SkillAssertionError } from '../src/skill-assertions.js';
import {
  DENSE_BUDGET_TOKENS,
  SKILL_PROBE_QUERIES,
  SKILL_TIER_SAVINGS_FLOOR_PCT,
  buildSkillIndex,
  estimateTokens,
  findSkillSection,
  generateDenseSummary,
  lintSkillLibrary,
  lintSkillText,
  measureSkillTierBenchmark,
  rankSkillCandidates,
  renderIndexLine,
  splitSkillSections,
  type SkillIndexRecord,
} from '../src/skill-tiers.js';
import type { ToolContext } from '../src/types.js';

const SEED_DIR = join(process.cwd(), '..', '..', 'seed', 'skills');
const ctx = { sessionId: 's1', botId: 'bot-a' } as ToolContext;

function makeSkillsDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'skill-tiers-'));
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, `${name}.md`), text);
  }
  return dir;
}

const SECTIONED = `---
name: sectioned
description: A skill with headed sections for node-tier tests.
---

# Sectioned Skill

Intro paragraph that belongs to the preamble.

## Alpha Setup

Alpha instructions: do the alpha thing first.

### Alpha Detail

Nested detail stays inside the alpha section.

## Beta Usage

Beta instructions: use it the beta way.
`;

describe('dense generation (deterministic, budgeted)', () => {
  it('is deterministic and fits the budget even for huge content', () => {
    const input = {
      name: 'big-skill',
      description: 'Does a very big thing repeatedly.',
      content: `# Big Skill\n\n${'## Section\n\nSome instructions that go on and on about the thing. '.repeat(200)}`,
    };
    const a = generateDenseSummary(input);
    const b = generateDenseSummary(input);
    expect(a).toBe(b);
    expect(estimateTokens(a)).toBeLessThanOrEqual(DENSE_BUDGET_TOKENS);
    expect(a).toContain('Does a very big thing');
  });

  it('includes the section map', () => {
    const dense = generateDenseSummary({
      name: 'sectioned',
      description: 'A skill with headed sections.',
      content: SECTIONED.split('---').slice(2).join('---'),
    });
    expect(dense).toContain('Sections:');
    expect(dense).toContain('Alpha Setup');
    expect(dense).toContain('Beta Usage');
  });
});

describe('index tier', () => {
  it('builds a record with scope, keywords and per-tier token counts', () => {
    const idx = buildSkillIndex({
      name: 'git-hygiene',
      description: 'Clean commits, branch names, and PR descriptions.',
      content:
        '# Git Hygiene\n\n1. Atomic commits — one logical change per commit.\n2. Message format — area plus imperative summary.\n3. Branches — feat/, fix/, chore/ prefixes, short kebab-case names.\n4. PRs — link the issue and list test evidence.',
      scope: 'seed',
    });
    expect(idx.id).toBe('git-hygiene');
    expect(idx.scope).toBe('seed');
    expect(idx.keywords.length).toBeGreaterThan(0);
    expect(idx.keywords.length).toBeLessThanOrEqual(6);
    expect(idx.tokens.full).toBeGreaterThan(idx.tokens.index);
    expect(idx.tokens.dense).toBeLessThanOrEqual(DENSE_BUDGET_TOKENS);
    expect(renderIndexLine(idx)).toMatch(/^- git-hygiene \[/);
  });

  it('on the real shipped library, index lines are measurably cheaper than summary lines', async () => {
    const loader = new SkillLoader(SEED_DIR);
    const indexes = await loader.listIndexes();
    let summaryTokens = 0;
    for (const name of loader.list()) {
      const s = await loader.getSummary(name);
      summaryTokens += estimateTokens(`- ${s.name}: ${s.description}`);
    }
    const indexTokens = indexes.reduce((sum, i) => sum + i.tokens.index, 0);
    expect(indexes.length).toBeGreaterThanOrEqual(30);
    // Measured 2026-12-01: 629 vs 708 tokens (~11% cheaper overall, and
    // the index form is BOUNDED per skill while descriptions are not).
    expect(indexTokens).toBeLessThan(summaryTokens);
    // The longest-description skill shows the real win: its index line
    // must cost less than half its summary line.
    const driving = indexes.find((i) => i.name === 'driving-kriyadot');
    expect(driving).toBeDefined();
    const drivingSummary = await loader.getSummary('driving-kriyadot');
    expect(driving!.tokens.index).toBeLessThan(estimateTokens(`- ${drivingSummary.name}: ${drivingSummary.description}`) / 2);
  });
});

describe('section (node) tier', () => {
  it('splitSkillSections keeps nested headings inside their parent', () => {
    const body = SECTIONED.split('---').slice(2).join('---');
    const sections = splitSkillSections(body);
    const alpha = sections.find((s) => s.heading === 'Alpha Setup');
    expect(alpha?.content).toContain('Alpha Detail');
    expect(findSkillSection(body, 'beta usage')?.content).toContain('beta way');
    expect(findSkillSection(body, 'nope')).toBeUndefined();
  });

  it('loadFull with a section returns only that section, with the whole-doc hash', async () => {
    const loader = new SkillLoader(makeSkillsDir({ sectioned: SECTIONED }));
    const full = await loader.loadFull('sectioned');
    const part = await loader.loadFull('sectioned', undefined, { section: 'Beta Usage' });
    expect(part.section).toBe('Beta Usage');
    expect(part.content).toContain('beta way');
    expect(part.content).not.toContain('Alpha instructions');
    expect(part.content.length).toBeLessThan(full.content.length);
    // Pin semantics: the hash is the WHOLE document's, section or not.
    expect(part.sha256).toBe(full.sha256);
  });

  it('an unknown section fails loudly, listing the available sections', async () => {
    const loader = new SkillLoader(makeSkillsDir({ sectioned: SECTIONED }));
    await expect(loader.loadFull('sectioned', undefined, { section: 'Gamma' })).rejects.toThrow(/Available sections/);
  });

  it('section loads pin the whole-document hash in the TOFU pin store', async () => {
    const dir = makeSkillsDir({ sectioned: SECTIONED });
    const pinDb = join(dir, 'pins.db');
    const loader = new SkillLoader(dir, { pinDbPath: pinDb });
    const part = await loader.loadFull('sectioned', undefined, { section: 'Alpha Setup' });
    const pins = new SkillPinStore(pinDb);
    expect(pins.getPin('sectioned')?.contentSha256).toBe(part.sha256);
    pins.close();
    loader.close();
  });

  it('H4 composition: assertions still evaluate (and block) on section loads', async () => {
    const guarded = `---
name: guarded
description: A guarded sectioned skill.
assertions:
  - expr: 'channel != ""'
    message: "A target channel is required."
---

# Guarded

## Only Section

Secret procedure steps.
`;
    const loader = new SkillLoader(makeSkillsDir({ guarded }));
    await expect(
      loader.loadFull('guarded', undefined, { section: 'Only Section', params: { channel: '' } }),
    ).rejects.toBeInstanceOf(SkillAssertionError);
    const ok = await loader.loadFull('guarded', undefined, {
      section: 'Only Section',
      params: { channel: 'general' },
    });
    expect(ok.content).toContain('Secret procedure steps');
  });
});

describe('retrieval flow (index → rank → dense → full)', () => {
  const dir = makeSkillsDir({
    'git-hygiene': `---\nname: git-hygiene\ndescription: Clean commits, branch names, and PR descriptions.\n---\n\n# Git Hygiene\n\nAtomic commits and tidy branches.\n`,
    'csv-cleaning': `---\nname: csv-cleaning\ndescription: Clean messy CSV files, dedupe rows, fix types.\n---\n\n# CSV Cleaning\n\nParse, dedupe, normalize.\n`,
    'sql-helper': `---\nname: sql-helper\ndescription: "SQL patterns: joins, aggregation, window functions."\n---\n\n# SQL Helper\n\nWrite queries.\n`,
  });

  it('searchSkills ranks the right skill first and exposes dense summaries', async () => {
    const loader = new SkillLoader(dir);
    const hits = await loader.searchSkills('clean up a messy csv spreadsheet with duplicate rows');
    expect(hits[0]?.index.name).toBe('csv-cleaning');
    expect(hits[0]?.dense).toContain('CSV');
    expect(estimateTokens(hits[0]!.dense)).toBeLessThanOrEqual(DENSE_BUDGET_TOKENS);
  });

  it('rankSkillCandidates returns [] for an empty query', () => {
    expect(rankSkillCandidates('  ', [])).toEqual([]);
  });

  it('search_skills tool returns candidates with dense; read_skill serves index/dense tiers', async () => {
    const loader = new SkillLoader(dir);
    const tools = createSkillTools(loader);
    const search = tools.find((t) => t.name === 'search_skills');
    const read = tools.find((t) => t.name === 'read_skill');
    expect(search).toBeDefined();
    expect(read).toBeDefined();
    const found = (await search!.handler({ query: 'write sql joins' }, ctx)) as {
      candidates: Array<{ name: string; dense: string }>;
    };
    expect(found.candidates[0]?.name).toBe('sql-helper');
    expect(found.candidates[0]?.dense.length).toBeGreaterThan(0);
    const denseTier = (await read!.handler({ name: 'sql-helper', tier: 'dense' }, ctx)) as { dense: string };
    expect(denseTier.dense).toContain('SQL');
    const indexTier = (await read!.handler({ name: 'sql-helper', tier: 'index' }, ctx)) as {
      index: SkillIndexRecord;
    };
    expect(indexTier.index.tokens.full).toBeGreaterThan(0);
    const sectionTier = (await read!.handler({ name: 'git-hygiene', section: 'Git Hygiene' }, ctx)) as {
      content: string;
      section?: string;
    };
    expect(sectionTier.section).toBe('Git Hygiene');
  });

  it('lazy dense: a pre-H1 skill file without a dense field still serves one', async () => {
    const loader = new SkillLoader(dir);
    const dense = loader.getDense('git-hygiene');
    expect(dense).toContain('Clean commits');
    expect(estimateTokens(dense)).toBeLessThanOrEqual(DENSE_BUDGET_TOKENS);
    const full = await loader.loadFull('git-hygiene');
    expect(full.dense).toBe(dense);
  });
});

describe('save-time dense through the H3-versioned store (H3/H4 composition)', () => {
  function makeStore(): { store: UserSkillStore; skillsDir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'skill-tiers-store-'));
    const dataDir = join(dir, 'data');
    const skillsDir = join(dataDir, 'skills');
    mkdirSync(dataDir, { recursive: true });
    const store = new UserSkillStore(dataDir, skillsDir, {});
    return { store, skillsDir };
  }

  it('createSkill writes a stored dense field within budget; the loader serves it verbatim', async () => {
    const { store, skillsDir } = makeStore();
    store.createSkill({
      name: 'report-writer',
      description: 'Write weekly status reports from raw notes.',
      instructions: '# Report Writer\n\n## Gather\n\nCollect the notes.\n\n## Draft\n\nWrite the report.',
      source: 'manual',
    });
    const raw = readFileSync(join(skillsDir, 'report-writer', 'SKILL.md'), 'utf8');
    expect(raw).toMatch(/^dense: /m);
    const loader = new SkillLoader(skillsDir);
    const dense = loader.getDense('report-writer');
    expect(dense).toContain('Write weekly status reports');
    expect(estimateTokens(dense)).toBeLessThanOrEqual(DENSE_BUDGET_TOKENS);
    // Lint-clean as stored.
    expect(lintSkillText(raw, 'report-writer', { requireStoredDense: true })).toEqual([]);
    store.close();
  });

  it('updateSkill regenerates the dense summary AND records an H3 version for the edit', () => {
    const { store, skillsDir } = makeStore();
    store.createSkill({
      name: 'report-writer',
      description: 'Write weekly status reports from raw notes.',
      instructions: 'Collect notes and write the report.',
      source: 'manual',
    });
    const before = readFileSync(join(skillsDir, 'report-writer', 'SKILL.md'), 'utf8');
    store.updateSkill('report-writer', {
      instructions: '## Invoices\n\nSummarize invoices into a payment table with totals.',
      description: 'Summarize invoices into payment tables.',
    });
    const after = readFileSync(join(skillsDir, 'report-writer', 'SKILL.md'), 'utf8');
    expect(after).not.toBe(before);
    const loader = new SkillLoader(skillsDir);
    expect(loader.getDense('report-writer')).toContain('invoices');
    // H3: both the create and the edit are recorded versions.
    const history = store.getSkillHistory('report-writer');
    expect(history.length).toBe(2);
    expect(history[1]?.version).toBe('1.0.1');
    store.close();
  });

  it('rollback restores the earlier version INCLUDING its dense field', () => {
    const { store, skillsDir } = makeStore();
    store.createSkill({
      name: 'report-writer',
      description: 'Write weekly status reports from raw notes.',
      instructions: 'Collect notes and write the report.',
      source: 'manual',
    });
    const v1 = readFileSync(join(skillsDir, 'report-writer', 'SKILL.md'), 'utf8');
    store.updateSkill('report-writer', { instructions: 'Totally different invoice content now.' });
    const { entry } = store.rollbackSkill('report-writer', 1);
    expect(entry.rollbackOf).toBe(1);
    const restored = readFileSync(join(skillsDir, 'report-writer', 'SKILL.md'), 'utf8');
    const loader = new SkillLoader(skillsDir);
    expect(loader.getDense('report-writer')).toContain('weekly status reports');
    // Only the version line differs from v1's bytes.
    expect(restored.replace(/^version: .*$/m, '')).toBe(v1.replace(/^version: .*$/m, ''));
    store.close();
  });
});

describe('lint (CI gate over the shipped library)', () => {
  it('the shipped seed library passes with stored dense required', () => {
    const files: Array<{ label: string; rawText: string }> = [];
    for (const entry of readdirSync(SEED_DIR, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push({ label: entry.name.slice(0, -3), rawText: readFileSync(join(SEED_DIR, entry.name), 'utf8') });
      } else if (entry.isDirectory() && existsSync(join(SEED_DIR, entry.name, 'SKILL.md'))) {
        files.push({ label: entry.name, rawText: readFileSync(join(SEED_DIR, entry.name, 'SKILL.md'), 'utf8') });
      }
    }
    expect(files.length).toBeGreaterThanOrEqual(30);
    const result = lintSkillLibrary(files, { requireStoredDense: true });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('a fixture skill missing its dense field is an ERROR when stored dense is required', () => {
    const raw = `---\nname: bare\ndescription: A bare skill.\n---\n\n# Bare\n\nBody.\n`;
    const issues = lintSkillText(raw, 'bare', { requireStoredDense: true });
    expect(issues.some((i) => i.rule === 'dense-missing' && i.severity === 'error')).toBe(true);
    // ...and only a warning for ad-hoc files (the loader generates lazily).
    const relaxed = lintSkillText(raw, 'bare');
    expect(relaxed.some((i) => i.rule === 'dense-missing' && i.severity === 'warning')).toBe(true);
  });

  it('an over-budget stored dense summary is an ERROR', () => {
    const fat = 'word '.repeat(200).trim();
    const raw = `---\nname: fat\ndescription: A fat skill.\ndense: ${JSON.stringify(fat)}\n---\n\n# Fat\n\nBody.\n`;
    const issues = lintSkillText(raw, 'fat', { requireStoredDense: true });
    expect(issues.some((i) => i.rule === 'dense-over-budget' && i.severity === 'error')).toBe(true);
  });

  it('malformed frontmatter and a missing description are ERRORs', () => {
    const bad = lintSkillText('---\nname: [unclosed\ndescription: x\n---\n\nBody.\n', 'bad');
    expect(bad.some((i) => i.rule === 'frontmatter-malformed' && i.severity === 'error')).toBe(true);
    const noDesc = lintSkillText('---\nname: nodesc\ndense: "short"\n---\n\nBody.\n', 'nodesc');
    expect(noDesc.some((i) => i.rule === 'index-missing' && i.severity === 'error')).toBe(true);
  });
});

describe('benchmark gate (CI)', () => {
  it('tiered savings on the real shipped library stay above the floor; probes resolve', async () => {
    const loader = new SkillLoader(SEED_DIR);
    const indexes = await loader.listIndexes();
    const bench = measureSkillTierBenchmark(indexes, SKILL_PROBE_QUERIES);
    // First measurement 2026-12-01: 86.0% savings, 15/15 probes at Pass 1.
    expect(bench.savingsPct).toBeGreaterThanOrEqual(SKILL_TIER_SAVINGS_FLOOR_PCT);
    expect(bench.pass1Count).toBeGreaterThanOrEqual(13);
    expect(bench.unresolvedCount).toBe(0);
  });

  it('the gate computation actually fails when a fixture corpus regresses', () => {
    // A "regressed" library: dense summaries nearly as large as the full
    // documents (the failure mode the gate exists to catch).
    const regressed: SkillIndexRecord[] = Array.from({ length: 6 }, (_, i) => {
      const full = 'full instructions '.repeat(20).trim(); // ~90 tokens
      return {
        id: `s${i}`,
        name: `s${i}`,
        scope: 'seed' as const,
        keywords: ['alpha'],
        tags: [],
        tokens: { index: 5, dense: estimateTokens(full), full: estimateTokens(full) },
        dense: full,
        description: 'alpha skill',
      };
    });
    const bench = measureSkillTierBenchmark(regressed, [{ query: 'alpha', expect: 's0' }]);
    expect(bench.savingsPct).toBeLessThan(SKILL_TIER_SAVINGS_FLOOR_PCT);
  });
});
