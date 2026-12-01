// SPDX-License-Identifier: Apache-2.0
// Always-on token safety ceiling + per-session caps (Hachi parity H2).
//
// Design adapted from OpenGigantic/hachi (Apache-2.0): Hachi's loop keeps
// budget enforcement as a loop invariant in layers — a per-turn cap, a
// per-session cap, and `_safety_ceiling_exceeded()`, a hard token ceiling
// that applies EVEN WHEN the user configured no budget at all, checked
// pre-flight as (current totals + the next call's worst-case output).
// KriyaDot already had the per-turn layer (opt-in `maxBudgetUsd`) and a
// host spend-cap gate (opt-in caps in @mvp/billing), but the default
// install — nothing configured anywhere — had NO ceiling: a runaway
// loop could spend without bound. This module is the missing always-on
// layer, re-implemented in our architecture (original code; no Hachi
// Python was copied).
//
// WHY token-based, not USD: the ceiling must bite for every provider,
// including keyless lanes, local models and subscription bridges whose
// prices are unknown (pricing.ts honestly prices those at $0, so a USD
// ceiling would never trip for exactly the lanes a runaway is most
// likely to use). Tokens are the one unit every provider reports.
//
// DEFAULT DERIVATION (10,000,000 tokens, session scope):
// - The session store's context budget defaults to 60,000 tokens
//   (sessions.ts), so one provider call carries at most ~60k prompt
//   tokens plus the runtime's 4,096-token output reserve
//   (estimateCallCostCents) — ~64k tokens per call, worst case.
// - The turn loop defaults to 8 iterations (DEFAULT_MAX_ITERATIONS),
//   so one maximally heavy turn accounts for ~512k tokens.
// - A normal interactive turn is far smaller: test fixtures use 15
//   tokens/call, and real chat turns are typically a few thousand
//   tokens — hundreds to thousands of normal turns fit under 10M.
// - 10M ≈ 19 consecutive maximally-heavy turns, or ~156 back-to-back
//   full-context calls. A legitimate interactive session does not
//   plausibly reach it; a runaway loop (the failure this exists for)
//   hits it in minutes instead of running forever.
// The ceiling is therefore a guardrail against loops, not a budget:
// users who want a real budget set maxBudgetUsd / spend caps, which
// compose with (and trip long before) this ceiling.
//
// CONFIGURATION (disabling requires a DELIBERATE act, never absence):
// - env KRIYADOT_SAFETY_CEILING_TOKENS: positive integer overrides the
//   default; `0` deliberately disables the ceiling.
// - RunTurnOptions.safetyCeilingTokens: per-turn override (0 disables).
// - RunTurnOptions.sessionTokenCap: a separate, usually lower,
//   per-session cap; unset → the ceiling itself applies at session
//   scope; 0 → no separate session cap (the ceiling still applies).
// Invalid env/option values (non-numeric, negative, fractional) fall
// back to the default — a typo must never silently remove protection.

import type { TokenUsage } from './types.js';

/** Default always-on safety ceiling: 10M tokens per session. See header. */
export const DEFAULT_SAFETY_CEILING_TOKENS = 10_000_000;

/** Env var that overrides (or, as `0`, deliberately disables) the ceiling. */
export const SAFETY_CEILING_ENV = 'KRIYADOT_SAFETY_CEILING_TOKENS';

/**
 * Worst-case output reserve for one provider call, in tokens. Matches
 * the reserve estimateCallCostCents already uses for USD projection, so
 * token and USD pre-flight projections agree about the next call.
 */
export const NEXT_CALL_OUTPUT_RESERVE_TOKENS = 4096;

/** Fraction naming for delegate caps: a child gets the parent's remaining headroom. */
export const DELEGATE_CAP_RULE = 'parent-remaining-headroom';

function parseCeilingValue(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

/**
 * Resolve the effective safety ceiling for a turn.
 * Precedence: explicit per-turn option → env → default.
 * Returns 0 only when a deliberate `0` was configured (disabled).
 */
export function resolveSafetyCeilingTokens(opts?: {
  option?: number;
  env?: NodeJS.ProcessEnv;
}): number {
  const fromOption = parseCeilingValue(opts?.option);
  if (fromOption !== undefined) return fromOption;
  const fromEnv = parseCeilingValue((opts?.env ?? process.env)[SAFETY_CEILING_ENV]);
  if (fromEnv !== undefined) return fromEnv;
  return DEFAULT_SAFETY_CEILING_TOKENS;
}

/**
 * Resolve the effective per-session cap. An explicit session cap wins;
 * otherwise the safety ceiling applies at session scope too (H2 layer
 * 2's default). 0 from an explicit session cap means "no separate
 * session cap" — the caller still enforces the ceiling itself.
 */
export function resolveSessionTokenCap(opts: {
  sessionCap?: number;
  ceilingTokens: number;
}): number {
  const explicit = parseCeilingValue(opts.sessionCap);
  if (explicit !== undefined) return explicit;
  return opts.ceilingTokens;
}

/**
 * Estimate the token size of the NEXT provider call: input estimated
 * from outgoing message text (~4 chars/token, the same heuristic as
 * estimateCallCostCents) plus the worst-case output reserve.
 */
export function projectNextCallTokens(messageChars: number): number {
  const input = Math.max(0, Math.ceil(messageChars / 4));
  return input + NEXT_CALL_OUTPUT_RESERVE_TOKENS;
}

export interface CeilingCheckInput {
  /** Tokens already spent by this session in earlier turns. */
  sessionPriorTokens: number;
  /** Tokens spent so far in the current turn. */
  turnTokens: number;
  /** Projected tokens for the next call (see projectNextCallTokens). */
  projectedNextCallTokens: number;
  /** Effective safety ceiling (0 = deliberately disabled). */
  ceilingTokens: number;
  /** Effective session cap (0 = no separate cap; ceiling still applies). */
  sessionCapTokens: number;
}

export interface CeilingVerdict {
  allowed: boolean;
  /** Which limit tripped, when blocked. */
  capKind?: 'safety-ceiling' | 'session-cap';
  /** sessionPrior + turn + projected next call. */
  projectedSessionTokens: number;
  /** The limit that was/would be enforced (the tighter applicable one). */
  effectiveLimit: number;
}

/**
 * Pure pre-flight check, shared by the runtime loop and unit tests.
 * The session cap is checked against the same projected total as the
 * ceiling; whichever limit is tighter and exceeded is reported, with
 * the explicit session cap taking naming precedence when both trip
 * (it is the more specific, user-chosen limit).
 */
export function checkCeiling(input: CeilingCheckInput): CeilingVerdict {
  const projectedSessionTokens =
    Math.max(0, input.sessionPriorTokens) +
    Math.max(0, input.turnTokens) +
    Math.max(0, input.projectedNextCallTokens);
  const sessionCap = input.sessionCapTokens;
  const ceiling = input.ceilingTokens;
  // An explicit session cap distinct from the ceiling is its own limit.
  if (sessionCap > 0 && sessionCap !== ceiling && projectedSessionTokens > sessionCap) {
    return { allowed: false, capKind: 'session-cap', projectedSessionTokens, effectiveLimit: sessionCap };
  }
  if (ceiling > 0 && projectedSessionTokens > ceiling) {
    return { allowed: false, capKind: 'safety-ceiling', projectedSessionTokens, effectiveLimit: ceiling };
  }
  if (sessionCap > 0 && projectedSessionTokens > sessionCap) {
    return { allowed: false, capKind: 'session-cap', projectedSessionTokens, effectiveLimit: sessionCap };
  }
  const limits = [ceiling, sessionCap].filter((n) => n > 0);
  return {
    allowed: true,
    projectedSessionTokens,
    effectiveLimit: limits.length > 0 ? Math.min(...limits) : 0,
  };
}

/**
 * Post-call backstop check: actual (not projected) session totals.
 * Returns the tripped capKind, or null when within limits.
 */
export function postCallCapKind(input: {
  sessionPriorTokens: number;
  turnTokens: number;
  ceilingTokens: number;
  sessionCapTokens: number;
}): 'safety-ceiling' | 'session-cap' | null {
  const total = Math.max(0, input.sessionPriorTokens) + Math.max(0, input.turnTokens);
  if (input.sessionCapTokens > 0 && input.sessionCapTokens !== input.ceilingTokens && total > input.sessionCapTokens) {
    return 'session-cap';
  }
  if (input.ceilingTokens > 0 && total > input.ceilingTokens) return 'safety-ceiling';
  if (input.sessionCapTokens > 0 && total > input.sessionCapTokens) return 'session-cap';
  return null;
}

/**
 * Per-delegate cap (H2 layer 2, review row 11): a delegated/child run
 * gets an explicit session cap equal to the parent's REMAINING
 * headroom under the parent's effective limit — never a fresh full
 * ceiling. This is the simplest honest derivation the existing
 * delegation plumbing supports: the child cannot spend tokens the
 * parent session did not have left. Returns 0 when the parent has no
 * headroom left (the child's first pre-flight check will refuse).
 */
export function deriveDelegateSessionCap(input: {
  parentSessionTokens: number;
  parentEffectiveLimit: number;
}): number {
  if (input.parentEffectiveLimit <= 0) return 0;
  return Math.max(0, input.parentEffectiveLimit - Math.max(0, input.parentSessionTokens));
}

/** Human-readable refusal for a ceiling/session-cap block. Names the limit and the raise path. */
export function formatCeilingMessage(input: {
  capKind: 'safety-ceiling' | 'session-cap';
  projectedSessionTokens: number;
  limitTokens: number;
  sessionPriorTokens: number;
  turnTokens: number;
}): string {
  const label = input.capKind === 'safety-ceiling' ? 'Safety ceiling reached' : 'Session cap reached';
  const limitName = input.capKind === 'safety-ceiling' ? 'safety ceiling' : 'session token cap';
  return (
    `${label}: this session has used ${input.sessionPriorTokens + input.turnTokens} tokens ` +
    `(${input.sessionPriorTokens} in earlier turns + ${input.turnTokens} this turn); ` +
    `the next call would bring it to ~${input.projectedSessionTokens} tokens, over the ${limitName} of ${input.limitTokens} tokens. ` +
    `The call was blocked before any cost was incurred. ` +
    `To continue, start a new session, or raise the limit: set a higher per-session cap (sessionTokenCap), ` +
    `set ${SAFETY_CEILING_ENV}=<tokens> (0 disables the safety ceiling deliberately), or pass safetyCeilingTokens for the turn. Turn stopped.`
  );
}

/** Total tokens of a usage record (defensive: totalTokens should already be prompt+completion). */
export function usageTotalTokens(usage: TokenUsage): number {
  const t = usage.totalTokens;
  if (typeof t === 'number' && Number.isFinite(t) && t > 0) return t;
  return Math.max(0, usage.promptTokens || 0) + Math.max(0, usage.completionTokens || 0);
}
