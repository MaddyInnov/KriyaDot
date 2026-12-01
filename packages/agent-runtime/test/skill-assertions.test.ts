// SPDX-License-Identifier: Apache-2.0
// H4 — Executable assertions inside skill artifacts:
//  (a) frontmatter parsing (object/string/assert forms, malformed → warnings, caps)
//  (b) the bounded deterministic evaluator (operators, precedence, literals,
//      unknown param → manual, syntax error → manual, type error → manual)
//  (c) enforcement at the SkillLoader.loadFull / read_skill seam
//      (fail blocks + message surfaces; manual surfaces; pass proceeds)
//  (d) composition: the verified-plans gate is unchanged by assertions
//  (e) round-trip through the H3 version-history pipeline (create/edit/rollback)
//  (f) import path: assertions travel with an imported skill and are enforced

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_ASSERTIONS_PER_SKILL,
  MAX_ASSERTION_EXPR_LENGTH,
  SkillAssertionError,
  evaluateSkillAssertion,
  evaluateSkillAssertions,
  manualAssertionNotice,
  parseSkillAssertions,
  type SkillAssertionSpec,
} from '../src/skill-assertions.js';
import {
  SkillLoader,
  createSkillTools,
  prepareSkillExecution,
} from '../src/skills.js';
import { UserSkillStore } from '../src/user-skills.js';
import { renderKriyaDotSkill } from '../src/agent-import.js';
import { verifyPlan, type PlanPolicyOracle, type StructuredPlan } from '../src/plan-verifier.js';

const ev = (expr: string, params: Record<string, unknown> = {}) =>
  evaluateSkillAssertion({ expr, message: `msg:${expr}` }, params);

// ---------------------------------------------------------------------------
// (a) Frontmatter parsing
// ---------------------------------------------------------------------------

describe('parseSkillAssertions', () => {
  it('parses { expr, message } object entries', () => {
    const { assertions, warnings } = parseSkillAssertions([
      { expr: 'channel != ""', message: 'A channel is required.' },
      { expr: 'retries >= 1' },
    ]);
    expect(warnings).toEqual([]);
    expect(assertions).toEqual([
      { expr: 'channel != ""', message: 'A channel is required.' },
      { expr: 'retries >= 1', message: 'Assertion failed: retries >= 1' },
    ]);
  });

  it('parses bare-string and Hachi-style assert entries', () => {
    const { assertions } = parseSkillAssertions([
      'mode == "safe"',
      'assert channel_name != "" "Channel name must not be empty"',
    ]);
    expect(assertions[0]).toEqual({ expr: 'mode == "safe"', message: 'Assertion failed: mode == "safe"' });
    expect(assertions[1]).toEqual({ expr: 'channel_name != ""', message: 'Channel name must not be empty' });
  });

  it('drops malformed entries with warnings, never throws', () => {
    const { assertions, warnings } = parseSkillAssertions([
      { message: 'no expr' },
      42,
      '',
      { expr: 'ok == true', message: 'fine' },
    ]);
    expect(assertions).toEqual([{ expr: 'ok == true', message: 'fine' }]);
    expect(warnings).toHaveLength(3);
    expect(parseSkillAssertions('not-a-list').warnings).toHaveLength(1);
    expect(parseSkillAssertions(undefined)).toEqual({ assertions: [], warnings: [] });
  });

  it('caps assertions per skill at MAX_ASSERTIONS_PER_SKILL with a warning', () => {
    const many = Array.from({ length: MAX_ASSERTIONS_PER_SKILL + 5 }, (_, i) => ({
      expr: `x == ${i}`,
      message: 'm',
    }));
    const { assertions, warnings } = parseSkillAssertions(many);
    expect(assertions).toHaveLength(MAX_ASSERTIONS_PER_SKILL);
    expect(warnings.some((w) => w.includes('more than'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (b) Evaluator
// ---------------------------------------------------------------------------

describe('evaluateSkillAssertion — operators and literals', () => {
  it('equality / inequality are strict (no coercion)', () => {
    expect(ev('a == 1', { a: 1 }).outcome).toBe('pass');
    expect(ev('a == "1"', { a: 1 }).outcome).toBe('fail');
    expect(ev('a != "x"', { a: 'y' }).outcome).toBe('pass');
    expect(ev('a == true', { a: true }).outcome).toBe('pass');
    expect(ev('a == null', { a: null }).outcome).toBe('pass');
    expect(ev("a == 'single'", { a: 'single' }).outcome).toBe('pass');
  });

  it('numeric and string ordering comparisons', () => {
    expect(ev('n < 5', { n: 4 }).outcome).toBe('pass');
    expect(ev('n <= 5', { n: 5 }).outcome).toBe('pass');
    expect(ev('n > 5', { n: 5 }).outcome).toBe('fail');
    expect(ev('n >= -2.5', { n: -2 }).outcome).toBe('pass');
    expect(ev('s < "m"', { s: 'abc' }).outcome).toBe('pass');
    expect(ev('s >= "m"', { s: 'abc' }).outcome).toBe('fail');
  });

  it('emptiness: empty()/nonempty() and == "" style', () => {
    expect(ev('empty(channel)', { channel: '' }).outcome).toBe('pass');
    expect(ev('empty(channel)', { channel: 'general' }).outcome).toBe('fail');
    expect(ev('nonempty(tags)', { tags: ['a'] }).outcome).toBe('pass');
    expect(ev('empty(tags)', { tags: [] }).outcome).toBe('pass');
    expect(ev('channel == ""', { channel: '' }).outcome).toBe('pass');
    expect(ev('channel != ""', { channel: '' }).outcome).toBe('fail');
  });

  it('membership: in [..] literal lists and in a list parameter', () => {
    expect(ev('region in ["eu", "us"]', { region: 'eu' }).outcome).toBe('pass');
    expect(ev('region in ["eu", "us"]', { region: 'ap' }).outcome).toBe('fail');
    expect(ev('level in [1, 2, 3]', { level: 2 }).outcome).toBe('pass');
    expect(ev('region in allowed', { region: 'eu', allowed: ['eu'] }).outcome).toBe('pass');
  });

  it('composition: && || ! with precedence and parentheses', () => {
    // && binds tighter than ||
    expect(ev('a == 1 || b == 2 && c == 3', { a: 9, b: 2, c: 9 }).outcome).toBe('fail');
    expect(ev('a == 1 || b == 2 && c == 3', { a: 9, b: 2, c: 3 }).outcome).toBe('pass');
    expect(ev('(a == 1 || b == 2) && c == 3', { a: 1, b: 9, c: 9 }).outcome).toBe('fail');
    expect(ev('!dryRun', { dryRun: false }).outcome).toBe('pass');
    expect(ev('!(n > 3)', { n: 2 }).outcome).toBe('pass');
    expect(ev('retries >= 1 && retries <= 5', { retries: 3 }).outcome).toBe('pass');
  });

  it('dotted identifiers walk nested parameter objects', () => {
    expect(ev('user.tier == "pro"', { user: { tier: 'pro' } }).outcome).toBe('pass');
    expect(ev('user.tier == "pro"', { user: {} }).reason).toBe('unknown-parameter');
  });
});

describe('evaluateSkillAssertion — manual degradation, never a guess', () => {
  it('unknown parameter → manual / unknown-parameter (distinct from syntax error)', () => {
    const r = ev('missing == 1', {});
    expect(r.outcome).toBe('manual');
    expect(r.reason).toBe('unknown-parameter');
  });

  it('syntax errors → manual / syntax-error', () => {
    for (const bad of ['a ==', 'a < b < c', '(a == 1', 'a ==== 1', 'a == "unterminated', 'a b']) {
      const r = ev(bad, { a: 1, b: 2 });
      expect(r.outcome, bad).toBe('manual');
      expect(r.reason, bad).toBe('syntax-error');
    }
  });

  it('type errors → manual / type-error (no truthiness or coercion guesses)', () => {
    expect(ev('s < 5', { s: 'abc' }).reason).toBe('type-error');
    expect(ev('!name', { name: 'x' }).reason).toBe('type-error');
    expect(ev('name', { name: 'x' }).reason).toBe('type-error'); // non-boolean result
    expect(ev('empty(n)', { n: 3 }).reason).toBe('type-error');
    expect(ev('x in 5', { x: 1 }).reason).toBe('type-error');
  });

  it('over-long expressions → manual / limit-exceeded, not evaluated', () => {
    const long = `a == "${'x'.repeat(MAX_ASSERTION_EXPR_LENGTH)}"`;
    const r = ev(long, { a: 'x' });
    expect(r.outcome).toBe('manual');
    expect(r.reason).toBe('limit-exceeded');
  });

  it('overall aggregation: fail beats manual beats pass', () => {
    const specs: SkillAssertionSpec[] = [
      { expr: 'a == 1', message: 'm1' },
      { expr: 'nope == 1', message: 'm2' },
      { expr: 'b == 2', message: 'm3' },
    ];
    expect(evaluateSkillAssertions(specs, { a: 1, b: 2 }).overall).toBe('manual');
    expect(evaluateSkillAssertions(specs, { a: 0, b: 2 }).overall).toBe('fail');
    expect(evaluateSkillAssertions([specs[0]!], { a: 1 }).overall).toBe('pass');
    expect(evaluateSkillAssertions([], {}).overall).toBe('pass');
  });
});

// ---------------------------------------------------------------------------
// (c) Enforcement at the loader / read_skill seam
// ---------------------------------------------------------------------------

function makeAssertingSkillsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'h4-skills-'));
  writeFileSync(
    join(dir, 'poster.md'),
    [
      '---',
      'name: poster',
      'description: Posts things to a channel',
      'assertions:',
      '  - expr: \'channel != ""\'',
      '    message: "A target channel is required before posting."',
      '  - expr: "retries >= 1 && retries <= 5"',
      '    message: "retries must be between 1 and 5."',
      '---',
      '',
      'Post the prepared message to the channel.',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'manualish.md'),
    [
      '---',
      'name: manualish',
      'description: Has an undecidable precondition',
      'assertions:',
      '  - expr: \'approver != ""\'',
      '    message: "An approver is required."',
      '---',
      '',
      'Do the thing once approved.',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'broken.md'),
    [
      '---',
      'name: broken',
      'description: Malformed assertion block',
      'assertions:',
      '  - message: "no expr here"',
      '  - expr: "ok == true"',
      '    message: "ok must be true"',
      '---',
      '',
      'Broken block body.',
      '',
    ].join('\n'),
  );
  return dir;
}

describe('SkillLoader assertion enforcement (H4)', () => {
  it('PASS: loads invisibly (content unchanged, report pass) with good params', async () => {
    const loader = new SkillLoader(makeAssertingSkillsDir());
    const skill = await loader.loadFull('poster', undefined, {
      params: { channel: 'general', retries: 3 },
    });
    expect(skill.content).toContain('Post the prepared message');
    expect(skill.assertionReport?.overall).toBe('pass');
  });

  it('FAIL: loadFull throws SkillAssertionError carrying the assertion message; no content', async () => {
    const loader = new SkillLoader(makeAssertingSkillsDir());
    const err = await loader
      .loadFull('poster', undefined, { params: { channel: '', retries: 3 } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkillAssertionError);
    expect((err as Error).message).toContain('A target channel is required before posting.');
    expect((err as SkillAssertionError).report.overall).toBe('fail');
  });

  it('MANUAL: unknown params load, but the report marks them manual (never silent)', async () => {
    const loader = new SkillLoader(makeAssertingSkillsDir());
    const skill = await loader.loadFull('manualish');
    expect(skill.content).toContain('Do the thing once approved.');
    expect(skill.assertionReport?.overall).toBe('manual');
    expect(skill.assertionReport?.results[0]?.reason).toBe('unknown-parameter');
    // prepareSkillExecution surfaces the manual precondition in the prompt.
    const prepared = prepareSkillExecution(skill, 'go');
    expect(prepared.prompt).toContain('could NOT be checked automatically');
    expect(prepared.prompt).toContain('approver != ""');
  });

  it('audit hook fires on fail and manual, not on pass', async () => {
    const events: string[] = [];
    const loader = new SkillLoader(makeAssertingSkillsDir(), {
      onSkillAssertion: ({ skill, report }) => events.push(`${skill}:${report.overall}`),
    });
    await loader.loadFull('poster', undefined, { params: { channel: 'g', retries: 1 } });
    await loader.loadFull('manualish').catch(() => undefined);
    await loader.loadFull('poster', undefined, { params: { channel: '', retries: 1 } }).catch(() => undefined);
    expect(events).toEqual(['manualish:manual', 'poster:fail']);
  });

  it('getAssertions / getAssertionWarnings expose declarations + lint warnings', () => {
    const loader = new SkillLoader(makeAssertingSkillsDir());
    expect(loader.getAssertions('poster')).toHaveLength(2);
    expect(loader.getAssertionWarnings('poster')).toEqual([]);
    expect(loader.getAssertions('broken')).toEqual([{ expr: 'ok == true', message: 'ok must be true' }]);
    expect(loader.getAssertionWarnings('broken')).toHaveLength(1);
    expect(loader.getAssertionWarnings('broken')[0]).toContain('malformed');
  });

  it('read_skill tool: fail blocks with the message; manual rides the result', async () => {
    const loader = new SkillLoader(makeAssertingSkillsDir());
    const [readSkill] = createSkillTools(loader);
    const ctx = { botId: 'bot-1', sessionId: 's1', actor: 'bot-1' } as never;

    const ok = (await readSkill!.handler(
      { name: 'poster', params: { channel: 'general', retries: 2 } },
      ctx,
    )) as Record<string, unknown>;
    expect(ok.content).toContain('Post the prepared message');
    expect(ok.manualAssertions).toBeUndefined();

    await expect(
      readSkill!.handler({ name: 'poster', params: { channel: '', retries: 2 } }, ctx),
    ).rejects.toThrow(/A target channel is required before posting/);

    const manual = (await readSkill!.handler({ name: 'manualish' }, ctx)) as Record<string, unknown>;
    expect(manual.content).toContain('Do the thing once approved.');
    expect(manual.notice).toContain('could NOT be checked automatically');
    expect(Array.isArray(manual.manualAssertions)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (d) Composition with verified plans: the plan gate is a separate layer
// ---------------------------------------------------------------------------

describe('composition with verified plans (H4)', () => {
  it('plan verification verdicts are identical whether or not a skill declares assertions', async () => {
    const oracle: PlanPolicyOracle = { simulate: async () => ({ effect: 'allow' }) };
    const plan: StructuredPlan = {
      steps: [{ id: 's1', tool: 'read_skill', args: { name: 'poster' }, dependsOn: [] }],
    };
    const before = await verifyPlan(plan, [], oracle);
    // Load (and block) the skill through the assertion layer in between.
    const loader = new SkillLoader(makeAssertingSkillsDir());
    await expect(
      loader.loadFull('poster', undefined, { params: { channel: '', retries: 1 } }),
    ).rejects.toBeInstanceOf(SkillAssertionError);
    const after = await verifyPlan(plan, [], oracle);
    expect(after.status).toBe(before.status);
    expect(after.steps.map((s) => s.status)).toEqual(before.steps.map((s) => s.status));
    // And the layers compose: a passing assertion load does not weaken the
    // plan gate — a denied step still blocks.
    const denyOracle: PlanPolicyOracle = {
      simulate: async () => ({ effect: 'deny', reason: 'policy says no' }),
    };
    const denied = await verifyPlan(plan, [], denyOracle);
    expect(denied.status).not.toBe('verified');
  });
});

// ---------------------------------------------------------------------------
// (e) Round-trip through the H3 versioning pipeline
// ---------------------------------------------------------------------------

describe('assertions survive the H3 history pipeline (H4)', () => {
  function makeStore(): { store: UserSkillStore; dataDir: string; skillsDir: string } {
    const dataDir = mkdtempSync(join(tmpdir(), 'h4-store-'));
    const skillsDir = join(dataDir, 'skills');
    mkdirSync(skillsDir, { recursive: true });
    return { store: new UserSkillStore(dataDir, skillsDir), dataDir, skillsDir };
  }

  const v1Assertions: SkillAssertionSpec[] = [
    { expr: 'channel != ""', message: 'A target channel is required before posting.' },
  ];

  it('create → edit (preserved) → edit (replaced) → rollback restores assertions intact', () => {
    const { store, skillsDir } = makeStore();
    store.createSkill({
      name: 'channel-poster',
      description: 'Posts to a channel',
      instructions: 'Post it.',
      source: 'manual',
      assertions: v1Assertions,
    });
    const fileOf = () => readFileSync(join(skillsDir, 'channel-poster', 'SKILL.md'), 'utf8');
    expect(fileOf()).toContain('assertions:');
    expect(fileOf()).toContain('channel != \\"\\"');
    // History v1 snapshot carries the block.
    expect(store.getSkillHistory('channel-poster')[0]?.content).toContain('assertions:');

    // Edit instructions only: assertions preserved verbatim.
    store.updateSkill('channel-poster', { instructions: 'Post it politely.' });
    const loader = new SkillLoader(skillsDir);
    expect(loader.getAssertions('channel-poster')).toEqual(v1Assertions);

    // Edit assertions explicitly: replaced, and versioned.
    const v2Assertions: SkillAssertionSpec[] = [
      { expr: 'retries >= 1', message: 'retries is required.' },
    ];
    store.updateSkill('channel-poster', { assertions: v2Assertions });
    expect(loader.getAssertions('channel-poster')).toEqual(v2Assertions);
    const history = store.getSkillHistory('channel-poster');
    expect(history).toHaveLength(3);
    expect(history[2]?.content).toContain('retries >= 1');

    // Rollback to v1: the original assertions are enforced again.
    store.rollbackSkill('channel-poster', 1);
    expect(loader.getAssertions('channel-poster')).toEqual(v1Assertions);
    store.close();
  });

  it('an authored skill with assertions is enforced after enable, via the loader', async () => {
    const { store, skillsDir } = makeStore();
    store.createSkill({
      name: 'channel-poster',
      description: 'Posts to a channel',
      instructions: 'Post it.',
      source: 'manual',
      assertions: v1Assertions,
    });
    store.enable('channel-poster', 'tester');
    const loader = new SkillLoader(skillsDir, {
      usabilityGate: (name, botId) => (store.isUserSkill(name) ? store.isUsable(name, botId) : true),
    });
    await expect(
      loader.loadFull('channel-poster', 'bot-1', { params: { channel: '' } }),
    ).rejects.toBeInstanceOf(SkillAssertionError);
    const ok = await loader.loadFull('channel-poster', 'bot-1', { params: { channel: 'general' } });
    expect(ok.assertionReport?.overall).toBe('pass');
    store.close();
  });

  it('structurally malformed assertions are rejected at save time', () => {
    const { store } = makeStore();
    expect(() =>
      store.createSkill({
        name: 'bad-assertions',
        description: 'x',
        instructions: 'y',
        source: 'manual',
        assertions: [{ expr: '  ', message: 'm' }],
      }),
    ).toThrow(/non-empty "expr"/);
    store.close();
  });
});

// ---------------------------------------------------------------------------
// (f) Import path: assertions travel with the artifact
// ---------------------------------------------------------------------------

describe('imported skills carry enforceable assertions (H4)', () => {
  it('renderKriyaDotSkill preserves a source assertions block; the loader enforces it', async () => {
    const source = [
      '---',
      'name: imported-poster',
      'description: Imported poster skill',
      'assertions:',
      '  - expr: \'channel != ""\'',
      '    message: "Imported: a channel is required."',
      '---',
      '',
      'Imported body.',
      '',
    ].join('\n');
    const rendered = renderKriyaDotSkill('imported-poster', 'Imported poster skill', source);
    expect(rendered).toContain('assertions:');
    expect(rendered).toContain('Imported: a channel is required.');

    // Simulate the import route: file lands in <dataDir>/skills, loader reads it.
    const dir = mkdtempSync(join(tmpdir(), 'h4-import-'));
    writeFileSync(join(dir, 'imported-poster.md'), rendered, 'utf8');
    const loader = new SkillLoader(dir);
    expect(loader.getAssertions('imported-poster')).toEqual([
      { expr: 'channel != ""', message: 'Imported: a channel is required.' },
    ]);
    await expect(loader.loadFull('imported-poster', undefined, { params: { channel: '' } })).rejects.toThrow(
      /Imported: a channel is required/,
    );
    const ok = await loader.loadFull('imported-poster', undefined, { params: { channel: 'general' } });
    expect(ok.content).toContain('Imported body.');
  });

  it('renderKriyaDotSkill output is unchanged for skills without assertions', () => {
    const out = renderKriyaDotSkill('pdf', 'Work with PDFs.', '---\nname: pdf\n---\n\nBody.');
    expect(out).toBe('---\nname: pdf\ndescription: Work with PDFs.\n---\n\nBody.\n');
  });

  it('manualAssertionNotice renders nothing for an all-pass report', () => {
    const report = evaluateSkillAssertions([{ expr: 'a == 1', message: 'm' }], { a: 1 });
    expect(manualAssertionNotice(report)).toBe('');
  });
});
