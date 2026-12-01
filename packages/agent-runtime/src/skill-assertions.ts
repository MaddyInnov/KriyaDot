// SPDX-License-Identifier: Apache-2.0
/**
 * Executable assertions inside skill artifacts (Hachi parity H4).
 *
 * Design adapted from OpenGigantic/hachi (Apache-2.0) — `core/assertion_eval.py`:
 * a skill carries machine-checkable PRECONDITIONS that a bounded,
 * deterministic evaluator checks against the skill's intended invocation
 * parameters BEFORE the skill's procedure runs. Re-implemented from the
 * design in TypeScript; original code only, no Hachi Python copied.
 *
 * This is a DIFFERENT layer from verified plans (plan-specs.ts /
 * plan-verifier.ts): the plan gate checks a whole tool-call plan against
 * policy specs at execution time. Assertions check the parameters a skill
 * is about to be invoked with, and they TRAVEL WITH THE SKILL ARTIFACT —
 * an imported/marketplace skill's preconditions are enforced by our
 * runtime with no host-side configuration. Where both layers apply, both
 * run; neither replaces the other.
 *
 * ---------------------------------------------------------------------------
 * Frontmatter format (follows the `validators:` pattern in validators.ts)
 * ---------------------------------------------------------------------------
 *
 * ```yaml
 * assertions:
 *   - expr: 'channel != ""'
 *     message: "A target channel is required before posting."
 *   - expr: "retries >= 1 && retries <= 5"
 *     message: "retries must be between 1 and 5."
 * ```
 *
 * Each entry is `{ expr, message }`; `message` defaults to
 * `Assertion failed: <expr>` when omitted. A bare string entry is also
 * accepted, in either of two forms:
 *   - `'<expr>'`                       (message defaults)
 *   - `'assert <expr> "<message>"'`    (Hachi's surface syntax)
 *
 * Malformed entries (not a string/object, missing/empty `expr`, over the
 * per-skill cap) are dropped at parse time and reported as warnings —
 * the same fail-soft posture as `parseValidatorSpecs` / activation-rule
 * parsing: a bad skill file must not break skill loading, but the problem
 * is never silent (see `parseSkillAssertions` warnings and
 * `SkillLoader.getAssertionWarnings`).
 *
 * ---------------------------------------------------------------------------
 * Grammar (hand-written tokenizer + recursive-descent parser; NO eval,
 * NO Function constructor, NO access to anything except the parameter map)
 * ---------------------------------------------------------------------------
 *
 *   expr        := or
 *   or          := and ( "||" and )*
 *   and         := unary ( "&&" unary )*
 *   unary       := "!" unary | comparison
 *   comparison  := primary ( compOp primary | "in" listOrIdent )?
 *   compOp      := "==" | "!=" | "<" | "<=" | ">" | ">="
 *   listOrIdent := "[" ( primary ( "," primary )* )? "]" | primary
 *   primary     := literal
 *                | identifier ( "." identifier )*        (parameter lookup)
 *                | "empty" "(" expr ")" | "nonempty" "(" expr ")"
 *                | "(" expr ")"
 *                | "-" number
 *   literal     := string ('…' or "…", backslash escapes)
 *                | number (integer or decimal)
 *                | "true" | "false" | "null"
 *
 * Semantics — deterministic, strict, no coercion:
 *   - Identifiers resolve ONLY against the invocation parameter map
 *     (dotted paths walk nested plain objects). An identifier that does
 *     not resolve is UNKNOWN — see outcomes below; it is never treated
 *     as falsy/empty.
 *   - `==` / `!=` are strict (no type coercion: `1 == "1"` is false);
 *     arrays/objects compare by JSON value.
 *   - Ordering operators require both operands to be numbers, or both
 *     strings; anything else is a type error (→ manual).
 *   - `empty(x)` is true for "" and []; `nonempty(x)` is its negation.
 *     Applied to any other type it is a type error (→ manual).
 *   - `x in [a, b]` / `x in someListParam` uses strict membership.
 *   - `&&` / `||` / `!` require boolean operands; a whole assertion must
 *     evaluate to a boolean. A non-boolean result is a type error
 *     (→ manual), never a truthiness guess.
 *   - Comparisons do not chain (`a < b < c` is a syntax error).
 *
 * ---------------------------------------------------------------------------
 * Outcomes — pass / fail / manual. NEVER a guess, NEVER a silent pass.
 * ---------------------------------------------------------------------------
 *
 *   - pass:   the expression evaluated to `true`.
 *   - fail:   the expression evaluated to `false`. The skill's procedure
 *             does NOT proceed; the assertion's message surfaces loudly.
 *   - manual: the expression could not be decided deterministically —
 *             syntax error, unknown parameter, type error, or a bound
 *             exceeded. `reason` distinguishes `unknown-parameter` from
 *             `syntax-error` (plus `type-error` / `limit-exceeded`).
 *             The skill may proceed ONLY with the manual assertions
 *             surfaced for human judgement (see skills.ts enforcement).
 *
 * Bounds (documented limits): at most MAX_ASSERTIONS_PER_SKILL (32)
 * assertions per skill; each expression at most MAX_ASSERTION_EXPR_LENGTH
 * (200) characters; parameter maps are read, never mutated; evaluation
 * is pure and synchronous.
 */

export const MAX_ASSERTIONS_PER_SKILL = 32;
export const MAX_ASSERTION_EXPR_LENGTH = 200;

/** One declared precondition: an expression plus the message shown on failure. */
export interface SkillAssertionSpec {
  expr: string;
  message: string;
}

/** Why an assertion could not be decided deterministically. */
export type SkillAssertionManualReason =
  | 'syntax-error'
  | 'unknown-parameter'
  | 'type-error'
  | 'limit-exceeded';

export type SkillAssertionOutcome = 'pass' | 'fail' | 'manual';

export interface SkillAssertionResult {
  expr: string;
  message: string;
  outcome: SkillAssertionOutcome;
  /** Set iff outcome is 'manual'. */
  reason?: SkillAssertionManualReason;
  /** Human-readable detail for manual outcomes (never a guessed verdict). */
  detail?: string;
}

export interface SkillAssertionReport {
  skill?: string;
  results: SkillAssertionResult[];
  /** fail if any assertion failed; else manual if any is manual; else pass. */
  overall: SkillAssertionOutcome;
}

export interface ParsedSkillAssertions {
  assertions: SkillAssertionSpec[];
  warnings: string[];
}

/**
 * Parse the `assertions` frontmatter field of a skill. Accepts a list of
 * `{ expr, message? }` objects or strings (plain expr, or Hachi-style
 * `assert <expr> "<message>"`). Malformed entries are dropped with a
 * warning — consistent with sibling frontmatter features
 * (parseValidatorSpecs skips malformed entries; activation parsing drops
 * invalid regexes) — except the warnings are RETURNED, not swallowed, so
 * the save/load lint path can surface them.
 */
export function parseSkillAssertions(raw: unknown): ParsedSkillAssertions {
  const assertions: SkillAssertionSpec[] = [];
  const warnings: string[] = [];
  if (raw === undefined || raw === null) return { assertions, warnings };
  if (!Array.isArray(raw)) {
    warnings.push('assertions: frontmatter value is not a list — assertions ignored.');
    return { assertions, warnings };
  }
  for (const [i, entry] of raw.entries()) {
    if (assertions.length >= MAX_ASSERTIONS_PER_SKILL) {
      warnings.push(
        `assertions: more than ${MAX_ASSERTIONS_PER_SKILL} assertions declared — extras ignored (entry ${i + 1}).`,
      );
      break;
    }
    const spec = parseAssertionEntry(entry);
    if (spec) assertions.push(spec);
    else warnings.push(`assertions: entry ${i + 1} is malformed (needs an "expr" string) — ignored.`);
  }
  return { assertions, warnings };
}

function parseAssertionEntry(entry: unknown): SkillAssertionSpec | null {
  if (typeof entry === 'string') {
    const text = entry.trim();
    if (!text) return null;
    // Hachi surface syntax: assert <expr> "<message>"
    if (text.startsWith('assert ')) {
      const rest = text.slice('assert '.length).trim();
      const m = /^(.*?)\s+"((?:[^"\\]|\\.)*)"\s*$/.exec(rest);
      if (m) {
        const expr = m[1]!.trim();
        if (!expr) return null;
        return { expr, message: m[2]!.replace(/\\"/g, '"').replace(/\\\\/g, '\\') };
      }
      return rest ? { expr: rest, message: `Assertion failed: ${rest}` } : null;
    }
    return { expr: text, message: `Assertion failed: ${text}` };
  }
  if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
    const e = entry as Record<string, unknown>;
    const expr = typeof e.expr === 'string' ? e.expr.trim() : '';
    if (!expr) return null;
    const message =
      typeof e.message === 'string' && e.message.trim() ? e.message.trim() : `Assertion failed: ${expr}`;
    return { expr, message };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

type Token =
  | { kind: 'ident'; value: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'op'; value: string }
  | { kind: 'punct'; value: string };

class Manual extends Error {
  constructor(
    readonly reason: SkillAssertionManualReason,
    message: string,
  ) {
    super(message);
  }
}

function syntaxError(detail: string): Manual {
  return new Manual('syntax-error', detail);
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let value = '';
      let closed = false;
      while (j < input.length) {
        const c = input[j]!;
        if (c === '\\' && j + 1 < input.length) {
          const esc = input[j + 1]!;
          value += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc;
          j += 2;
          continue;
        }
        if (c === ch) {
          closed = true;
          break;
        }
        value += c;
        j++;
      }
      if (!closed) throw syntaxError(`unterminated string literal in "${input}"`);
      tokens.push({ kind: 'string', value });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] ?? ''))) {
      const m = /^[0-9]+(?:\.[0-9]+)?|^\.[0-9]+/.exec(input.slice(i));
      if (!m) throw syntaxError(`invalid number in "${input}"`);
      tokens.push({ kind: 'number', value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i))!;
      tokens.push({ kind: 'ident', value: m[0] });
      i += m[0].length;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      tokens.push({ kind: 'op', value: two });
      i += 2;
      continue;
    }
    if (ch === '<' || ch === '>' || ch === '!') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if ('()[],.-'.includes(ch)) {
      tokens.push({ kind: 'punct', value: ch });
      i++;
      continue;
    }
    throw syntaxError(`unexpected character "${ch}" in "${input}"`);
  }
  return tokens;
}

// ---------------------------------------------------------------------------
// Parser (recursive descent over the grammar in the header)
// ---------------------------------------------------------------------------

type AstNode =
  | { type: 'literal'; value: unknown }
  | { type: 'param'; path: string[] }
  | { type: 'not'; operand: AstNode }
  | { type: 'and' | 'or'; left: AstNode; right: AstNode }
  | { type: 'compare'; op: string; left: AstNode; right: AstNode }
  | { type: 'in'; left: AstNode; right: AstNode }
  | { type: 'list'; items: AstNode[] }
  | { type: 'call'; fn: 'empty' | 'nonempty'; operand: AstNode };

class Parser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): AstNode {
    const node = this.parseOr();
    if (this.pos < this.tokens.length) {
      throw syntaxError(`unexpected trailing input near "${this.describe(this.tokens[this.pos]!)}"`);
    }
    return node;
  }

  private describe(t: Token): string {
    return t.kind === 'number' ? String(t.value) : t.value;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private next(): Token {
    const t = this.tokens[this.pos++];
    if (!t) throw syntaxError('unexpected end of expression');
    return t;
  }

  private expectPunct(value: string): void {
    const t = this.next();
    if (t.kind !== 'punct' || t.value !== value) {
      throw syntaxError(`expected "${value}", found "${this.describe(t)}"`);
    }
  }

  private parseOr(): AstNode {
    let left = this.parseAnd();
    while (this.peek()?.kind === 'op' && this.peek()?.value === '||') {
      this.next();
      left = { type: 'or', left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): AstNode {
    let left = this.parseUnary();
    while (this.peek()?.kind === 'op' && this.peek()?.value === '&&') {
      this.next();
      left = { type: 'and', left, right: this.parseUnary() };
    }
    return left;
  }

  private parseUnary(): AstNode {
    const t = this.peek();
    if (t?.kind === 'op' && t.value === '!') {
      this.next();
      return { type: 'not', operand: this.parseUnary() };
    }
    return this.parseComparison();
  }

  private parseComparison(): AstNode {
    const left = this.parsePrimary();
    const t = this.peek();
    if (t?.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(t.value)) {
      this.next();
      const right = this.parsePrimary();
      const after = this.peek();
      if (after?.kind === 'op' && ['==', '!=', '<', '<=', '>', '>='].includes(after.value)) {
        throw syntaxError('chained comparisons are not supported');
      }
      return { type: 'compare', op: t.value, left, right };
    }
    if (t?.kind === 'ident' && t.value === 'in') {
      this.next();
      const rhs = this.peek();
      const right =
        rhs?.kind === 'punct' && rhs.value === '[' ? this.parseList() : this.parsePrimary();
      return { type: 'in', left, right };
    }
    return left;
  }

  private parseList(): AstNode {
    this.expectPunct('[');
    const items: AstNode[] = [];
    if (this.peek()?.kind === 'punct' && this.peek()?.value === ']') {
      this.next();
      return { type: 'list', items };
    }
    for (;;) {
      items.push(this.parsePrimary());
      const t = this.next();
      if (t.kind === 'punct' && t.value === ']') break;
      if (t.kind !== 'punct' || t.value !== ',') {
        throw syntaxError(`expected "," or "]" in list, found "${this.describe(t)}"`);
      }
    }
    return { type: 'list', items };
  }

  private parsePrimary(): AstNode {
    const t = this.next();
    if (t.kind === 'string' || t.kind === 'number') return { type: 'literal', value: t.value };
    if (t.kind === 'punct' && t.value === '-') {
      const n = this.next();
      if (n.kind !== 'number') throw syntaxError('"-" must precede a number literal');
      return { type: 'literal', value: -n.value };
    }
    if (t.kind === 'punct' && t.value === '(') {
      const inner = this.parseOr();
      this.expectPunct(')');
      return inner;
    }
    if (t.kind === 'punct' && t.value === '[') {
      this.pos--; // re-read as a list
      return this.parseList();
    }
    if (t.kind === 'ident') {
      if (t.value === 'true') return { type: 'literal', value: true };
      if (t.value === 'false') return { type: 'literal', value: false };
      if (t.value === 'null') return { type: 'literal', value: null };
      if (t.value === 'empty' || t.value === 'nonempty') {
        const open = this.peek();
        if (open?.kind === 'punct' && open.value === '(') {
          this.next();
          const operand = this.parseOr();
          this.expectPunct(')');
          return { type: 'call', fn: t.value, operand };
        }
      }
      if (t.value === 'in') throw syntaxError('"in" without a left-hand value');
      const path = [t.value];
      while (this.peek()?.kind === 'punct' && this.peek()?.value === '.') {
        this.next();
        const seg = this.next();
        if (seg.kind !== 'ident') throw syntaxError('expected a name after "."');
        path.push(seg.value);
      }
      return { type: 'param', path };
    }
    throw syntaxError(`unexpected token "${this.describe(t)}"`);
  }
}

// ---------------------------------------------------------------------------
// Evaluator (pure, synchronous; reads the parameter map, never mutates it)
// ---------------------------------------------------------------------------

function strictEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a !== null && b !== null && typeof a === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return false;
}

function typeName(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function evalNode(node: AstNode, params: Record<string, unknown>): unknown {
  switch (node.type) {
    case 'literal':
      return node.value;
    case 'list':
      return node.items.map((item) => evalNode(item, params));
    case 'param': {
      let cur: unknown = params;
      for (const seg of node.path) {
        if (cur === null || typeof cur !== 'object' || !(seg in (cur as Record<string, unknown>))) {
          throw new Manual(
            'unknown-parameter',
            `parameter "${node.path.join('.')}" is not present in the invocation parameters`,
          );
        }
        cur = (cur as Record<string, unknown>)[seg];
      }
      return cur;
    }
    case 'not': {
      const v = evalNode(node.operand, params);
      if (typeof v !== 'boolean') {
        throw new Manual('type-error', `"!" requires a boolean operand, got ${typeName(v)}`);
      }
      return !v;
    }
    case 'and':
    case 'or': {
      const l = evalNode(node.left, params);
      const r = evalNode(node.right, params);
      if (typeof l !== 'boolean' || typeof r !== 'boolean') {
        throw new Manual(
          'type-error',
          `"${node.type === 'and' ? '&&' : '||'}" requires boolean operands, got ${typeName(l)} and ${typeName(r)}`,
        );
      }
      return node.type === 'and' ? l && r : l || r;
    }
    case 'compare': {
      const l = evalNode(node.left, params);
      const r = evalNode(node.right, params);
      if (node.op === '==') return strictEqual(l, r);
      if (node.op === '!=') return !strictEqual(l, r);
      const comparable =
        (typeof l === 'number' && typeof r === 'number') ||
        (typeof l === 'string' && typeof r === 'string');
      if (!comparable) {
        throw new Manual(
          'type-error',
          `"${node.op}" requires two numbers or two strings, got ${typeName(l)} and ${typeName(r)}`,
        );
      }
      const a = l as number;
      const b = r as number;
      switch (node.op) {
        case '<':
          return a < b;
        case '<=':
          return a <= b;
        case '>':
          return a > b;
        default:
          return a >= b;
      }
    }
    case 'in': {
      const l = evalNode(node.left, params);
      const r = evalNode(node.right, params);
      if (!Array.isArray(r)) {
        throw new Manual('type-error', `"in" requires a list on its right side, got ${typeName(r)}`);
      }
      return r.some((item) => strictEqual(item, l));
    }
    case 'call': {
      const v = evalNode(node.operand, params);
      if (typeof v !== 'string' && !Array.isArray(v)) {
        throw new Manual(
          'type-error',
          `${node.fn}() requires a string or list, got ${typeName(v)}`,
        );
      }
      const isEmpty = v.length === 0;
      return node.fn === 'empty' ? isEmpty : !isEmpty;
    }
  }
}

/** Evaluate ONE assertion against the invocation parameters. Never throws. */
export function evaluateSkillAssertion(
  spec: SkillAssertionSpec,
  params: Record<string, unknown>,
): SkillAssertionResult {
  const base = { expr: spec.expr, message: spec.message };
  if (spec.expr.length > MAX_ASSERTION_EXPR_LENGTH) {
    return {
      ...base,
      outcome: 'manual',
      reason: 'limit-exceeded',
      detail: `expression is ${spec.expr.length} chars (limit ${MAX_ASSERTION_EXPR_LENGTH}) — not evaluated`,
    };
  }
  try {
    const ast = new Parser(tokenize(spec.expr)).parse();
    const value = evalNode(ast, params ?? {});
    if (typeof value !== 'boolean') {
      return {
        ...base,
        outcome: 'manual',
        reason: 'type-error',
        detail: `expression evaluated to ${typeName(value)}, not a boolean — no verdict guessed`,
      };
    }
    return { ...base, outcome: value ? 'pass' : 'fail' };
  } catch (err) {
    if (err instanceof Manual) {
      return { ...base, outcome: 'manual', reason: err.reason, detail: err.message };
    }
    return {
      ...base,
      outcome: 'manual',
      reason: 'syntax-error',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Evaluate all of a skill's assertions. Pure + synchronous. */
export function evaluateSkillAssertions(
  specs: readonly SkillAssertionSpec[],
  params: Record<string, unknown>,
): SkillAssertionReport {
  const results = specs.map((s) => evaluateSkillAssertion(s, params));
  const overall: SkillAssertionOutcome = results.some((r) => r.outcome === 'fail')
    ? 'fail'
    : results.some((r) => r.outcome === 'manual')
      ? 'manual'
      : 'pass';
  return { results, overall };
}

/**
 * Thrown by the enforcement seam (SkillLoader.loadFull) when a skill's
 * assertions FAIL against the invocation parameters: the skill's
 * procedure must not proceed, and the failed assertions' messages are
 * the loud, user-visible reason.
 */
export class SkillAssertionError extends Error {
  readonly report: SkillAssertionReport;
  constructor(skillName: string, report: SkillAssertionReport) {
    const failed = report.results.filter((r) => r.outcome === 'fail');
    super(
      `Skill "${skillName}" preconditions failed — the skill was NOT loaded. ` +
        failed.map((r) => `[${r.expr}] ${r.message}`).join(' '),
    );
    this.name = 'SkillAssertionError';
    this.report = report;
  }
}

/** Render the manual assertions of a report as a surfaced notice block. */
export function manualAssertionNotice(report: SkillAssertionReport): string {
  const manual = report.results.filter((r) => r.outcome === 'manual');
  if (manual.length === 0) return '';
  const lines = manual.map(
    (r) => `- assert ${r.expr} — needs human judgement (${r.reason}: ${r.detail ?? 'undecided'})`,
  );
  return (
    'Skill preconditions that could NOT be checked automatically — verify them yourself ' +
    'before following this skill:\n' +
    lines.join('\n')
  );
}
