// SPDX-License-Identifier: Apache-2.0
// Webhook payload field filter (OpenMausBot update delta D1, upstream
// v0.1.155: "Webhook triggers can filter on a field in the payload").
//
// A trigger may carry ONE optional filter: a dot-path field in the JSON
// payload plus a comparison. A delivery whose payload does not match is
// acknowledged but never starts the routine — senders that fire one hook
// for many event kinds (GitHub, Stripe-style fan-out) no longer wake a
// bot for events it does not care about.
//
// Design constraints:
// - The evaluator is a pure, bounded function: dot-path depth ≤ 5, field
//   segments are plain identifiers (no brackets, no prototype keys), and
//   comparisons are string-based so numbers/booleans in the payload
//   compare by their JSON spelling. No eval, no regex from user input.
// - Validation is strict at write time (trigger create/PATCH) so a bad
//   filter fails loudly at configuration, never silently at delivery.
// - A filter NEVER weakens authentication: both webhook routers evaluate
//   it only after the caller has authenticated and the body has parsed.

/** Comparison operators a payload filter may use. */
export type WebhookPayloadFilterOp = 'equals' | 'contains' | 'exists';

export interface WebhookPayloadFilter {
  /** Dot path into the JSON payload, e.g. "action" or "pull_request.merged". */
  field: string;
  op: WebhookPayloadFilterOp;
  /** Comparison value for equals/contains (ignored for exists). */
  value?: string;
}

const FIELD_SEGMENT = /^[A-Za-z0-9_-]+$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);
export const WEBHOOK_FILTER_MAX_DEPTH = 5;
export const WEBHOOK_FILTER_MAX_VALUE_LEN = 500;

/**
 * Validate an untrusted filter shape (route/store boundary). Returns the
 * normalized filter, or undefined when the input is undefined/null (no
 * filter). Throws on any malformed shape — callers surface that as a 400.
 */
export function validateWebhookPayloadFilter(input: unknown): WebhookPayloadFilter | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('payloadFilter must be an object { field, op, value? }');
  }
  const rec = input as Record<string, unknown>;
  const field = rec.field;
  if (typeof field !== 'string' || !field.trim()) {
    throw new Error('payloadFilter.field must be a non-empty string');
  }
  const segments = field.trim().split('.');
  if (segments.length > WEBHOOK_FILTER_MAX_DEPTH) {
    throw new Error(`payloadFilter.field may nest at most ${WEBHOOK_FILTER_MAX_DEPTH} levels`);
  }
  for (const seg of segments) {
    if (!FIELD_SEGMENT.test(seg) || FORBIDDEN_SEGMENTS.has(seg)) {
      throw new Error(`payloadFilter.field segment "${seg}" is not allowed`);
    }
  }
  const op = rec.op;
  if (op !== 'equals' && op !== 'contains' && op !== 'exists') {
    throw new Error('payloadFilter.op must be "equals", "contains" or "exists"');
  }
  let value: string | undefined;
  if (op !== 'exists') {
    if (typeof rec.value !== 'string' || rec.value.length === 0) {
      throw new Error(`payloadFilter.value must be a non-empty string for op "${op}"`);
    }
    if (rec.value.length > WEBHOOK_FILTER_MAX_VALUE_LEN) {
      throw new Error(`payloadFilter.value exceeds ${WEBHOOK_FILTER_MAX_VALUE_LEN} characters`);
    }
    value = rec.value;
  }
  return { field: segments.join('.'), op, ...(value !== undefined ? { value } : {}) };
}

/** Serialize a validated filter for storage; undefined stays undefined. */
export function serializeWebhookPayloadFilter(filter: WebhookPayloadFilter | undefined): string | undefined {
  return filter ? JSON.stringify(filter) : undefined;
}

/** Parse a stored filter; corrupt JSON degrades to "no filter" (never throws). */
export function parseWebhookPayloadFilter(raw: string | null | undefined): WebhookPayloadFilter | undefined {
  if (!raw) return undefined;
  try {
    return validateWebhookPayloadFilter(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

/** Read a dot-path out of a parsed JSON body. Objects only; arrays are leaves. */
export function readPayloadField(body: unknown, field: string): unknown {
  let cur: unknown = body;
  for (const seg of field.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/** String spelling used for equals/contains: strings as-is, other JSON scalars via String(). */
function fieldSpelling(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/**
 * Evaluate a filter against a parsed payload. Objects/arrays at the field
 * never match equals/contains (a filter is about scalar fields); exists is
 * about presence of any non-undefined value.
 */
export function evaluateWebhookPayloadFilter(filter: WebhookPayloadFilter, body: unknown): boolean {
  const raw = readPayloadField(body, filter.field);
  if (filter.op === 'exists') return raw !== undefined;
  const spelling = fieldSpelling(raw);
  if (spelling === undefined || filter.value === undefined) return false;
  return filter.op === 'equals' ? spelling === filter.value : spelling.includes(filter.value);
}
