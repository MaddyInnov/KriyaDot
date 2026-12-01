// SPDX-License-Identifier: Apache-2.0
/**
 * Tiered skill-content retrieval (Hachi parity H1).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0) — its `.og` engine
 * retrieves skill content in three ranked passes (a ~30-token routing
 * index per file → short "dense" summaries of the candidates → the full
 * node actually needed), lints the format so a missing index or an
 * over-budget dense section is a hard CI error, and gates CI on a token
 * -savings benchmark vs dump-all loading. Re-implemented here in
 * TypeScript over KriyaDot's existing markdown skill format — original
 * code only, no Hachi Python copied, and no vector-store dependency
 * (ranking is BM25 over local text; the embedding leg already exists
 * elsewhere in this package for other surfaces).
 *
 * The three tiers, as they map onto our skills:
 *
 *  1. INDEX — one generated record per skill: id/name, origin scope,
 *     keywords/tags, and the token counts of all three tiers. This is
 *     what rides in the system prompt (one bounded line per skill,
 *     rendered by `renderIndexLine`), replacing the unbounded
 *     name+description summary lines: a user skill's description may be
 *     up to 500 chars (~125 tokens), while an index line is capped by
 *     construction (name + ≤6 keywords).
 *  2. DENSE — a short summary of the skill, budgeted at
 *     DENSE_BUDGET_TOKENS (120). Generated DETERMINISTICALLY at
 *     skill-save time (frontmatter description + section headings +
 *     first body lines; NO LLM call in the save path — zero paid usage,
 *     no save-time latency lottery) and stored in the skill's
 *     frontmatter as `dense:`. Skills that predate the field get one
 *     generated lazily at load — never a boot-time mass migration.
 *     Retrieval exposes dense summaries for the top-K ranked candidates
 *     before any full load happens.
 *  3. FULL / NODE — the whole skill document, or a single SECTION of it
 *     (by heading) when the caller asks for one node. Section loads pin
 *     and assertion-check the WHOLE document exactly as a full load
 *     does (see SkillLoader.loadFull in skills.ts) — a section is a
 *     view onto the pinned document, not a separately trusted artifact.
 *
 * Retrieval flow (SkillLoader.searchSkills + the search_skills /
 * read_skill tools): index scan → BM25 rank over index+dense text →
 * dense summaries for the top candidates → full/section load of the
 * chosen one. `measureSkillTierBenchmark` prices that flow against
 * dump-all loading over a fixed probe set; the package test suite gates
 * CI on the savings staying above SKILL_TIER_SAVINGS_FLOOR_PCT.
 *
 * Token accounting uses a deterministic chars/4 estimator. It is not a
 * model tokenizer — it does not need to be: the benchmark compares two
 * loading strategies over the SAME texts, so a consistent estimator
 * measures the ratio honestly.
 */

import matter from 'gray-matter';

/** Dense-tier budget: a stored dense summary must fit in this many tokens. */
export const DENSE_BUDGET_TOKENS = 120;
/** Keywords carried on an index record (bounds the index line's cost). */
export const INDEX_MAX_KEYWORDS = 6;
/** Default number of candidates whose dense summaries a search exposes. */
export const DENSE_CANDIDATE_TOP_K = 3;

/**
 * CI benchmark gate floor for tiered-retrieval token savings vs
 * dump-all, in percent. Derivation (first measurement, 2026-12-01, over
 * the 35 shipped seed skills + the fixed probe set below): savings
 * measured 86.0% (avg tiered cost 1,123 tokens/probe vs 8,035 dump-all;
 * all 15 probes resolved at Pass 1). The floor is set ~11 points under
 * the measurement — high enough that a real regression (e.g. dense
 * budget doubling, or the index tier silently growing back into
 * summaries) trips it, low enough that adding a few ordinary skills
 * does not. Re-derive, don't just lower, if a legitimate corpus change
 * moves the measurement. (Hachi's 80% floor is their corpus's number;
 * ours is set from OUR measurement, per the H1 spec.)
 */
export const SKILL_TIER_SAVINGS_FLOOR_PCT = 75;

/** Deterministic token estimate: ceil(chars / 4). See header note. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// ---------------------------------------------------------------------------
// Text helpers (all pure + deterministic)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
  (
    'a an the and or of to for in on with by is are be as at from into your you it its this that ' +
    'skill skills use used using when how what why not no yes do does can will should would ' +
    'one two all any each per via etc get set make made way ways step steps first'
  ).split(' '),
);

/** Lowercase word tokens (letters/digits, len ≥ 2), in encounter order. */
export function tokenizeWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function stripMarkdown(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[*_#>]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Markdown section headings of a skill body, in document order. */
export function skillHeadings(content: string): string[] {
  const out: string[] = [];
  for (const line of content.split('\n')) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) out.push(stripMarkdown(m[2] ?? ''));
  }
  return out;
}

export interface SkillSection {
  /** Heading text ('' for the preamble before the first heading). */
  heading: string;
  /** Heading level 1–6 (0 for the preamble). */
  level: number;
  /** The section's text, heading line included (preamble: raw text). */
  content: string;
}

/**
 * Split a skill body into sections at ATX headings.
 *
 * Boundary rule: when the shallowest heading level occurs exactly once
 * (the document's H1 title) and deeper headings exist, the sections are
 * the headings at the next level down — the title + preamble form their
 * own section, and deeper sub-headings stay inside their parent section
 * (an H3 detail block belongs to its H2 section). Otherwise sections
 * split at the shallowest level present. A document with a single
 * heading is a single section.
 */
export function splitSkillSections(content: string): SkillSection[] {
  const lines = content.split('\n');
  const headingAt = lines.map((line) => {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    return m ? { level: (m[1] ?? '').length, text: stripMarkdown(m[2] ?? '') } : null;
  });
  const headings = headingAt.filter((h): h is { level: number; text: string } => h !== null);
  if (headings.length === 0) {
    const text = content.trim();
    return text ? [{ heading: '', level: 0, content: text }] : [];
  }
  const minLevel = Math.min(...headings.map((h) => h.level));
  const minCount = headings.filter((h) => h.level === minLevel).length;
  const deeperLevels = [...new Set(headings.map((h) => h.level).filter((l) => l > minLevel))].sort((a, b) => a - b);
  const boundaryLevel = minCount === 1 && deeperLevels.length > 0 ? (deeperLevels[0] ?? minLevel) : minLevel;

  const sections: SkillSection[] = [];
  let current: { heading: string; level: number; lines: string[] } = { heading: '', level: 0, lines: [] };
  let seenHeading = false;
  const flush = () => {
    const text = current.lines.join('\n').trim();
    if (text) sections.push({ heading: current.heading, level: current.level, content: text });
  };
  lines.forEach((line, i) => {
    const h = headingAt[i];
    // The first heading always opens a section; later headings open one
    // only at the boundary level (or at/above the title level).
    if (h && (!seenHeading || h.level === boundaryLevel || h.level <= minLevel)) {
      if (seenHeading || current.lines.some((l) => l.trim())) flush();
      current = { heading: h.text, level: h.level, lines: [line] };
      seenHeading = true;
      return;
    }
    current.lines.push(line);
  });
  flush();
  return sections;
}

/** Normalize a heading for lookup: lowercase, collapsed whitespace. */
export function normalizeHeading(heading: string): string {
  return heading.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Find one section by heading: exact normalized match first, then a
 * unique prefix match. Returns undefined when nothing (or an ambiguous
 * prefix) matches — the caller fails loudly with the available list.
 */
export function findSkillSection(content: string, query: string): SkillSection | undefined {
  const sections = splitSkillSections(content);
  // Headings are stored markdown-stripped, so strip the query the same
  // way (a caller may pass the raw heading text, backticks and all).
  const q = normalizeHeading(stripMarkdown(query));
  if (!q) return undefined;
  const exact = sections.find((s) => s.heading && normalizeHeading(s.heading) === q);
  if (exact) return exact;
  const prefix = sections.filter((s) => s.heading && normalizeHeading(s.heading).startsWith(q));
  return prefix.length === 1 ? prefix[0] : undefined;
}

/** Section headings available in a skill body (for error messages). */
export function listSkillSectionHeadings(content: string): string[] {
  return splitSkillSections(content)
    .map((s) => s.heading)
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// Keyword derivation + index tier
// ---------------------------------------------------------------------------

/**
 * Derive a skill's index keywords, deterministically: declared
 * keywords/tags first (normalized, in declared order), then the most
 * frequent content words across name + description + headings
 * (frequency desc, alphabetical tie-break), stopwords and 1–2 char
 * tokens excluded, name tokens always eligible. Capped at
 * INDEX_MAX_KEYWORDS.
 */
export function deriveSkillKeywords(input: {
  name: string;
  description: string;
  content: string;
  declared?: string[];
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (w: string) => {
    const t = w.toLowerCase().trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  for (const d of input.declared ?? []) {
    for (const w of tokenizeWords(d)) push(w);
  }
  // Name tokens are the strongest routing signal — always candidates.
  const nameTokens = tokenizeWords(input.name.replace(/[-_]/g, ' '));
  const freq = new Map<string, number>();
  const corpus = `${input.name.replace(/[-_]/g, ' ')} ${input.description} ${skillHeadings(input.content).join(' ')}`;
  for (const w of tokenizeWords(corpus)) {
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    freq.set(w, (freq.get(w) ?? 0) + 1);
  }
  for (const t of nameTokens) if (t.length >= 3 && !STOPWORDS.has(t)) freq.set(t, (freq.get(t) ?? 0) + 2);
  const ranked = [...freq.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  for (const [w] of ranked) {
    if (out.length >= INDEX_MAX_KEYWORDS) break;
    push(w);
  }
  return out.slice(0, INDEX_MAX_KEYWORDS);
}

/** One skill's INDEX-tier record (tier 1). */
export interface SkillIndexRecord {
  /** Skill id — the loader name (same key as read_skill's `name`). */
  id: string;
  name: string;
  /** Origin scope: which directory the skill was loaded from. */
  scope: 'seed' | 'user';
  keywords: string[];
  tags: string[];
  /** Token counts per tier, measured with estimateTokens. */
  tokens: { index: number; dense: number; full: number };
  /** The dense summary this record routes to (stored or generated). */
  dense: string;
  description: string;
}

/**
 * The one-line index form that rides in the system prompt:
 * `- name [kw1, kw2, kw3]`. Bounded by construction (name + ≤6 short
 * keywords), unlike a description line whose cost grows with whatever
 * the author wrote.
 */
export function renderIndexLine(index: Pick<SkillIndexRecord, 'name' | 'keywords'>): string {
  return index.keywords.length > 0 ? `- ${index.name} [${index.keywords.join(', ')}]` : `- ${index.name}`;
}

/** Build an index record from a skill's parts. Pure + deterministic. */
export function buildSkillIndex(input: {
  name: string;
  description: string;
  content: string;
  scope: 'seed' | 'user';
  declaredKeywords?: string[];
  tags?: string[];
  dense?: string;
}): SkillIndexRecord {
  const dense = input.dense?.trim()
    ? input.dense.trim()
    : generateDenseSummary({ name: input.name, description: input.description, content: input.content });
  const keywords = deriveSkillKeywords({
    name: input.name,
    description: input.description,
    content: input.content,
    declared: [...(input.declaredKeywords ?? []), ...(input.tags ?? [])],
  });
  const record: SkillIndexRecord = {
    id: input.name,
    name: input.name,
    scope: input.scope,
    keywords,
    tags: [...(input.tags ?? [])],
    tokens: { index: 0, dense: estimateTokens(dense), full: estimateTokens(input.content) },
    dense,
    description: input.description,
  };
  record.tokens.index = estimateTokens(renderIndexLine(record));
  return record;
}

// ---------------------------------------------------------------------------
// Dense tier: deterministic generation at save time (no LLM, ever)
// ---------------------------------------------------------------------------

/**
 * Generate a skill's DENSE summary deterministically: the frontmatter
 * description, then the section map, then the first substantive body
 * lines — composed in that order and truncated at a word boundary to
 * fit DENSE_BUDGET_TOKENS. Same input → same output, always, so a
 * stored dense field can be regenerated and compared, and the save path
 * never pays for (or waits on) a model call.
 */
export function generateDenseSummary(input: { name: string; description: string; content: string }): string {
  const charBudget = DENSE_BUDGET_TOKENS * 4;
  const parts: string[] = [];
  const desc = stripMarkdown(input.description ?? '');
  if (desc) parts.push(desc.endsWith('.') ? desc : `${desc}.`);
  const headings = skillHeadings(input.content).filter(
    (h) => normalizeHeading(h) !== normalizeHeading(input.name.replace(/[-_]/g, ' ')),
  );
  if (headings.length > 0) parts.push(`Sections: ${headings.join('; ')}.`);
  let dense = parts.join(' ');
  if (estimateTokens(dense) < DENSE_BUDGET_TOKENS) {
    // Top up with the first substantive body lines (not headings, not
    // table/code fences) until the budget is nearly used.
    for (const rawLine of input.content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('|')) continue;
      const clean = stripMarkdown(line.replace(/^[-*+]\s+/, '').replace(/^\d+[.)]\s+/, ''));
      if (clean.length < 12) continue;
      const candidate = dense ? `${dense} ${clean}` : clean;
      if (estimateTokens(candidate) > DENSE_BUDGET_TOKENS) break;
      dense = candidate;
      if (estimateTokens(dense) >= DENSE_BUDGET_TOKENS - 10) break;
    }
  }
  if (dense.length > charBudget) {
    // Hard cap at a word boundary — the budget is a lint-enforced
    // invariant, not a hope.
    const cut = dense.slice(0, charBudget);
    const lastSpace = cut.lastIndexOf(' ');
    dense = (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
  }
  return dense;
}

// ---------------------------------------------------------------------------
// Ranking: BM25 over index + dense text
// ---------------------------------------------------------------------------

/**
 * BM25 ranking of index records against a query. Each record's document
 * is field-weighted by repetition (name ×3, keywords ×2, dense +
 * description ×1) — the standard cheap way to weight fields in a
 * single-document BM25. Deterministic: score desc, name asc tie-break.
 * Only records with score > 0 are returned.
 */
/**
 * Crude suffix stemmer for the ranking leg only: "debugging"/"debug",
 * "scraping"/"scrape", "visualizations"/"visualization" must meet.
 * Applied identically to query and document tokens, so it can only
 * merge forms, never invent matches. Keywords/index lines keep the
 * unstemmed surface forms (they are human-facing).
 */
function stemForRank(word: string): string {
  let w = word;
  if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
  // Undouble a trailing consonant left by suffix removal (debugg→debug).
  if (w.length > 3 && /(.)\1$/.test(w) && !'aeiou'.includes(w.charAt(w.length - 1))) w = w.slice(0, -1);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  // Final-e drop so scrape/scraping meet at scrap.
  if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

export function rankSkillCandidates(
  query: string,
  indexes: SkillIndexRecord[],
  opts: { topK?: number } = {},
): Array<{ index: SkillIndexRecord; score: number }> {
  const queryTerms = [...new Set(tokenizeWords(query).filter((t) => t.length >= 2).map(stemForRank))];
  if (queryTerms.length === 0 || indexes.length === 0) return [];
  const docs = indexes.map((idx) => {
    const nameText = idx.name.replace(/[-_]/g, ' ');
    const weighted = [
      ...Array(3).fill(nameText),
      ...Array(2).fill(idx.keywords.join(' ')),
      idx.description,
      idx.dense,
    ].join(' ');
    return { idx, tokens: tokenizeWords(weighted).map(stemForRank) };
  });
  const avgLen = docs.reduce((s, d) => s + d.tokens.length, 0) / docs.length || 1;
  const df = new Map<string, number>();
  for (const term of queryTerms) {
    df.set(term, docs.filter((d) => d.tokens.includes(term)).length);
  }
  const k1 = 1.2;
  const b = 0.75;
  const scored = docs.map((d) => {
    const tf = new Map<string, number>();
    for (const t of d.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const term of queryTerms) {
      const f = tf.get(term) ?? 0;
      if (f === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - n + 0.5) / (n + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.tokens.length) / avgLen)));
    }
    return { index: d.idx, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, c) => c.score - a.score || (a.index.name < c.index.name ? -1 : 1))
    .slice(0, opts.topK ?? DENSE_CANDIDATE_TOP_K);
}

// ---------------------------------------------------------------------------
// Lint: the format gate (wired into the package test suite = CI)
// ---------------------------------------------------------------------------

export interface SkillLintIssue {
  skill: string;
  rule: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface SkillLintResult {
  issues: SkillLintIssue[];
  errors: SkillLintIssue[];
  warnings: SkillLintIssue[];
  ok: boolean;
}

/**
 * Lint one raw SKILL.md text. Rules:
 *  - `frontmatter-malformed` (error): no/invalid YAML frontmatter.
 *  - `index-missing` (error): no name or no description — the index
 *    record cannot be generated, so routing to this skill is impossible.
 *  - `dense-missing` (error when `requireStoredDense`): no stored
 *    `dense:` field. Shipped skills must carry one (it is generated at
 *    save time); ad-hoc files are only warned, since the loader can
 *    generate one lazily.
 *  - `dense-over-budget` (error): the stored (or generated) dense
 *    summary exceeds DENSE_BUDGET_TOKENS.
 */
export function lintSkillText(
  rawText: string,
  skillLabel: string,
  opts: { requireStoredDense?: boolean } = {},
): SkillLintIssue[] {
  const issues: SkillLintIssue[] = [];
  let data: Record<string, unknown>;
  let content: string;
  try {
    const parsed = matter(rawText);
    data = parsed.data as Record<string, unknown>;
    content = parsed.content;
    if (!rawText.startsWith('---')) throw new Error('no frontmatter block');
  } catch {
    issues.push({
      skill: skillLabel,
      rule: 'frontmatter-malformed',
      severity: 'error',
      message: `Skill "${skillLabel}": frontmatter is missing or not valid YAML.`,
    });
    return issues;
  }
  const name = typeof data.name === 'string' && data.name ? data.name : skillLabel;
  const description = typeof data.description === 'string' ? data.description : '';
  if (!data.name || !description) {
    issues.push({
      skill: skillLabel,
      rule: 'index-missing',
      severity: 'error',
      message: `Skill "${skillLabel}": name/description missing — the index record cannot be generated.`,
    });
  }
  const storedDense = typeof data.dense === 'string' && data.dense.trim() ? data.dense.trim() : undefined;
  if (!storedDense) {
    issues.push({
      skill: skillLabel,
      rule: 'dense-missing',
      severity: opts.requireStoredDense ? 'error' : 'warning',
      message: `Skill "${skillLabel}": no stored dense summary (frontmatter \`dense:\`); shipped skills must carry one (generate it at save time).`,
    });
  }
  const dense =
    storedDense ?? generateDenseSummary({ name, description, content });
  if (estimateTokens(dense) > DENSE_BUDGET_TOKENS) {
    issues.push({
      skill: skillLabel,
      rule: 'dense-over-budget',
      severity: 'error',
      message: `Skill "${skillLabel}": dense summary is ${estimateTokens(dense)} tokens, over the ${DENSE_BUDGET_TOKENS}-token budget.`,
    });
  }
  return issues;
}

/** Lint a set of named raw skill texts into one result. */
export function lintSkillLibrary(
  skills: Array<{ label: string; rawText: string }>,
  opts: { requireStoredDense?: boolean } = {},
): SkillLintResult {
  const issues = skills.flatMap((s) => lintSkillText(s.rawText, s.label, opts));
  const errors = issues.filter((i) => i.severity === 'error');
  const warnings = issues.filter((i) => i.severity === 'warning');
  return { issues, errors, warnings, ok: errors.length === 0 };
}

// ---------------------------------------------------------------------------
// Benchmark: tiered flow vs dump-all over a fixed probe set (CI gate)
// ---------------------------------------------------------------------------

/** Fixed probe queries: a user need phrased naturally + the skill it needs. */
export const SKILL_PROBE_QUERIES: Array<{ query: string; expect: string }> = [
  { query: 'write clean git commits and branch names for a pull request', expect: 'git-hygiene' },
  { query: 'debug a failing program systematically and find the root cause', expect: 'debugging-method' },
  { query: 'design a REST API with endpoints and error responses', expect: 'api-design' },
  { query: 'write unit tests with pytest fixtures', expect: 'testing-pytest' },
  { query: 'clean a messy CSV file with duplicate rows', expect: 'csv-cleaning' },
  { query: 'create charts and visualizations from data', expect: 'data-viz' },
  { query: 'write a regular expression to match email addresses', expect: 'regex-guide' },
  { query: 'schedule a recurring cron job', expect: 'cron-scheduling' },
  { query: 'write SQL queries to join tables', expect: 'sql-helper' },
  { query: 'package a python project for publishing', expect: 'python-packaging' },
  { query: 'docker containers and images basics', expect: 'docker-basics' },
  { query: 'check whether a claim is true and verify facts', expect: 'fact-checking' },
  { query: 'draft a professional email', expect: 'email-drafts' },
  { query: 'scrape data from websites', expect: 'web-scraping' },
  { query: 'typescript design patterns and types', expect: 'typescript-patterns' },
];

export interface SkillTierBenchmarkResult {
  skillCount: number;
  /** Tokens if every skill's full content were loaded for every probe. */
  dumpAllTokens: number;
  /** Mean tiered cost per probe: all index lines + top-K dense + 1 full. */
  avgTieredTokensPerProbe: number;
  savingsPct: number;
  probes: Array<{
    query: string;
    expect: string;
    /** 1 = resolved at the index/ranking pass (top-1), 2 = resolved in the dense candidate set, 0 = unresolved. */
    resolvedAtPass: 0 | 1 | 2;
    tieredTokens: number;
  }>;
  pass1Count: number;
  pass2Count: number;
  unresolvedCount: number;
}

/**
 * Measure the tiered flow against dump-all over the probe set. Cost
 * model per probe: every skill's index line (the prompt surface) + the
 * dense summaries of the top-K ranked candidates + the full content of
 * the single chosen skill (the expected one when it is in the candidate
 * set, else the top-ranked one — a wrong full load is still a full
 * load). Pure token accounting over local data — no model calls.
 */
export function measureSkillTierBenchmark(
  indexes: SkillIndexRecord[],
  probes: Array<{ query: string; expect: string }> = SKILL_PROBE_QUERIES,
  opts: { topK?: number } = {},
): SkillTierBenchmarkResult {
  const topK = opts.topK ?? DENSE_CANDIDATE_TOP_K;
  const indexTotal = indexes.reduce((s, i) => s + i.tokens.index, 0);
  const dumpAllTokens = indexes.reduce((s, i) => s + i.tokens.full, 0);
  const byName = new Map(indexes.map((i) => [i.name, i]));
  const results = probes.map((probe) => {
    const ranked = rankSkillCandidates(probe.query, indexes, { topK });
    const denseTokens = ranked.reduce((s, r) => s + r.index.tokens.dense, 0);
    const top = ranked[0]?.index;
    const expected = byName.get(probe.expect);
    const inCandidates = ranked.some((r) => r.index.name === probe.expect);
    const chosen = inCandidates && expected ? expected : top;
    const tieredTokens = indexTotal + denseTokens + (chosen ? chosen.tokens.full : 0);
    const resolvedAtPass: 0 | 1 | 2 = top?.name === probe.expect ? 1 : inCandidates ? 2 : 0;
    return { query: probe.query, expect: probe.expect, resolvedAtPass, tieredTokens };
  });
  const avgTiered = results.length > 0 ? results.reduce((s, r) => s + r.tieredTokens, 0) / results.length : 0;
  return {
    skillCount: indexes.length,
    dumpAllTokens,
    avgTieredTokensPerProbe: avgTiered,
    savingsPct: dumpAllTokens > 0 ? (1 - avgTiered / dumpAllTokens) * 100 : 0,
    probes: results,
    pass1Count: results.filter((r) => r.resolvedAtPass === 1).length,
    pass2Count: results.filter((r) => r.resolvedAtPass === 2).length,
    unresolvedCount: results.filter((r) => r.resolvedAtPass === 0).length,
  };
}
