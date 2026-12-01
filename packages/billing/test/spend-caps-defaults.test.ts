// SPDX-License-Identifier: Apache-2.0
// H2 — enforced daily-ledger default + UTC day bucketing:
// - with NO user-configured caps, a documented default global daily
//   cap applies and enforces through checkSpendCaps
// - an explicit user cap replaces the default; env 0 disables it
//   deliberately; invalid env falls back to the default
// - daily windows bucket on UTC (Hachi BB-56: a 23:45 IST turn must
//   not split across two ledger days)
// Zero paid API usage — local SQLite + pure math only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_DAILY_CAP_CENTS,
  checkSpendCaps,
  defaultDailyCapCentsFromEnv,
  effectiveSpendCaps,
  periodBounds,
  spendCapStatuses,
  startOfUtcDay,
  SpendCapStore,
} from '../src/spend-caps.js';
import type { SpendCapConfig } from '../src/spend-caps.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mvp-spendcaps-h2-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const emptyCaps = (): SpendCapConfig => ({ global: { dailyCents: null, monthlyCents: null }, bots: {} });
const ENV = 'KRIYADOT_DEFAULT_DAILY_CAP_CENTS';

describe('defaultDailyCapCentsFromEnv', () => {
  it('unset/invalid → built-in default; positive int → override; 0 → disabled', () => {
    expect(defaultDailyCapCentsFromEnv({})).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(DEFAULT_DAILY_CAP_CENTS).toBe(1000);
    expect(defaultDailyCapCentsFromEnv({ [ENV]: '250' })).toBe(250);
    expect(defaultDailyCapCentsFromEnv({ [ENV]: '0' })).toBeNull();
    expect(defaultDailyCapCentsFromEnv({ [ENV]: 'abc' })).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(defaultDailyCapCentsFromEnv({ [ENV]: '-1' })).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(defaultDailyCapCentsFromEnv({ [ENV]: '1.5' })).toBe(DEFAULT_DAILY_CAP_CENTS);
  });
});

describe('effectiveSpendCaps (H2 defaults layer)', () => {
  it('fills the default global daily cap when none is configured', () => {
    const eff = effectiveSpendCaps(emptyCaps(), {});
    expect(eff.globalDailyIsDefault).toBe(true);
    expect(eff.caps.global.dailyCents).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(eff.caps.global.monthlyCents).toBeNull();
  });

  it('an explicit user daily cap replaces the default', () => {
    const cfg = emptyCaps();
    cfg.global.dailyCents = 500;
    const eff = effectiveSpendCaps(cfg, {});
    expect(eff.globalDailyIsDefault).toBe(false);
    expect(eff.caps.global.dailyCents).toBe(500);
  });

  it('env 0 disables the default deliberately (back to opt-in only)', () => {
    const eff = effectiveSpendCaps(emptyCaps(), { [ENV]: '0' });
    expect(eff.globalDailyIsDefault).toBe(false);
    expect(eff.defaultDailyCapCents).toBeNull();
    expect(eff.caps.global.dailyCents).toBeNull();
  });

  it('SpendCapStore.getEffectiveConfig matches the pure layer', () => {
    const store = new SpendCapStore(join(dir, 'billing.db'));
    expect(store.getConfig().global.dailyCents).toBeNull(); // raw stays raw
    const eff = store.getEffectiveConfig({});
    expect(eff.caps.global.dailyCents).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(eff.globalDailyIsDefault).toBe(true);
    store.setCap('global', undefined, 'day', 42);
    expect(store.getEffectiveConfig({}).caps.global.dailyCents).toBe(42);
    store.close();
  });
});

describe('(d) default daily cap enforced via checkSpendCaps', () => {
  it('blocks when today\'s spend + estimate would exceed the DEFAULT cap', () => {
    const eff = effectiveSpendCaps(emptyCaps(), {});
    const res = checkSpendCaps({
      caps: eff.caps,
      botId: 'scout',
      estimatedAdditionalCents: 20,
      spentLookup: () => 990,
      now: Date.now(),
    });
    expect(res.allowed).toBe(false);
    expect(res.violations[0]).toMatchObject({ scope: 'global', period: 'day', capCents: DEFAULT_DAILY_CAP_CENTS, spentCents: 990 });
  });

  it('allows spend under the default cap', () => {
    const eff = effectiveSpendCaps(emptyCaps(), {});
    const res = checkSpendCaps({
      caps: eff.caps,
      botId: 'scout',
      estimatedAdditionalCents: 20,
      spentLookup: () => 100,
      now: Date.now(),
    });
    expect(res.allowed).toBe(true);
  });

  it('statuses flag the default cap as isDefault', () => {
    const eff = effectiveSpendCaps(emptyCaps(), {});
    const statuses = spendCapStatuses({
      caps: eff.caps,
      spentLookup: () => 250,
      globalDailyIsDefault: eff.globalDailyIsDefault,
      now: Date.now(),
    });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ scope: 'global', period: 'day', capCents: DEFAULT_DAILY_CAP_CENTS, spentCents: 250, isDefault: true });
  });
});

describe('(d2) UTC day bucketing', () => {
  it('startOfUtcDay is UTC midnight regardless of local timezone', () => {
    const ts = Date.UTC(2026, 0, 15, 18, 15, 30); // 23:45 IST on 15 Jan
    expect(startOfUtcDay(ts)).toBe(Date.UTC(2026, 0, 15));
    const b = periodBounds('day', ts);
    expect(b).toEqual({ start: Date.UTC(2026, 0, 15), end: Date.UTC(2026, 0, 16) });
  });

  it('BB-56 case: 01:00 IST belongs to the PREVIOUS UTC day', () => {
    // 2026-01-16 01:00 IST = 2026-01-15 19:30 UTC. Local-time bucketing
    // in IST would file it under 16 Jan; UTC bucketing files it under
    // 15 Jan — one ledger day per UTC day, host-timezone independent.
    const ts = Date.UTC(2026, 0, 15, 19, 30);
    expect(periodBounds('day', ts).start).toBe(Date.UTC(2026, 0, 15));
    // And an event 30 minutes before UTC midnight stays in the same
    // UTC day as an event 30 minutes after IST midnight that precedes it.
    const earlier = Date.UTC(2026, 0, 15, 18, 15); // 23:45 IST, 15 Jan
    expect(periodBounds('day', earlier).start).toBe(periodBounds('day', ts).start);
  });

  it('month bounds remain defined (local-month convention unchanged)', () => {
    const ts = Date.UTC(2026, 5, 15, 12, 0);
    const b = periodBounds('month', ts);
    expect(b.end).toBeGreaterThan(b.start);
    expect(b.start).toBeLessThanOrEqual(ts);
    expect(ts).toBeLessThan(b.end);
  });
});
