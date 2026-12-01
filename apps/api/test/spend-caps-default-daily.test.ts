// SPDX-License-Identifier: Apache-2.0
// H2 — enforced daily-ledger default at the API wiring layer:
// - makeSpendCapGate enforces the DEFAULT global daily cap even when
//   the user configured no caps at all (default install protected)
// - GET /usage/spend-caps exposes the effective caps + default flags
//   while the raw config still reports what the user configured
// Zero paid API usage — local SQLite only.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BillingLedger, CostTracker, DEFAULT_DAILY_CAP_CENTS, MockBillingProvider, SpendCapStore, UsageMeter } from '@mvp/billing';
import { makeSpendCapGate } from '../src/spend-caps.js';
import { registerBillingRoutes } from '../src/billing.js';

let dir: string;
let costTracker: CostTracker;
let spendCapStore: SpendCapStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'api-spendgate-h2-'));
  costTracker = new CostTracker(join(dir, 'billing.db'));
  spendCapStore = new SpendCapStore(join(dir, 'billing.db'));
});
afterEach(() => {
  costTracker.close();
  spendCapStore.close();
});

describe('makeSpendCapGate with NO user-configured caps (H2 default)', () => {
  it('enforces the default daily cap: spend near it + estimate over it blocks', async () => {
    costTracker.record({
      feature: 'chat',
      step: 'turn',
      inputTokens: 0,
      outputTokens: 0,
      costCents: DEFAULT_DAILY_CAP_CENTS - 10,
      botId: 'scout',
    });
    const gate = makeSpendCapGate('scout', costTracker, spendCapStore);
    const verdict = await gate(20);
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.message).toContain('Spend cap reached');
  });

  it('allows calls while today\'s spend is well under the default cap', async () => {
    costTracker.record({ feature: 'chat', step: 'turn', inputTokens: 0, outputTokens: 0, costCents: 100, botId: 'scout' });
    const gate = makeSpendCapGate('scout', costTracker, spendCapStore);
    expect(await gate(50)).toEqual({ allowed: true });
  });

  it('an explicit user cap still wins over the default', async () => {
    spendCapStore.setCap('global', undefined, 'day', 100);
    const gate = makeSpendCapGate('scout', costTracker, spendCapStore);
    expect((await gate(150)).allowed).toBe(false);
  });
});

describe('GET /usage/spend-caps effective view (H2)', () => {
  let server: ReturnType<import('node:http').Server> | null = null;
  let baseUrl = '';

  beforeEach(async () => {
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerBillingRoutes(router, {
      dataDir: dir,
      meter: new UsageMeter(join(dir, 'billing.db')),
      ledger: new BillingLedger(join(dir, 'billing.db')),
      provider: new MockBillingProvider(),
      costTracker,
      spendCaps: spendCapStore,
    });
    app.use('/api/billing', router);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = (server as unknown as { address(): AddressInfo }).address();
    baseUrl = `http://127.0.0.1:${addr.port}/api/billing`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => (server as unknown as { close(cb: () => void): void }).close(() => resolve()));
    server = null;
  });

  it('raw config stays unconfigured; effective config carries the default, flagged', async () => {
    const res = await fetch(`${baseUrl}/usage/spend-caps`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      config: { global: { dailyCents: number | null } };
      statuses: unknown[];
      effectiveConfig: { global: { dailyCents: number | null } };
      effectiveStatuses: Array<{ scope: string; period: string; capCents: number; isDefault?: boolean }>;
      defaults: { globalDailyCapCents: number | null; globalDailyIsDefault: boolean };
    };
    expect(body.config.global.dailyCents).toBeNull();
    expect(body.statuses).toEqual([]);
    expect(body.effectiveConfig.global.dailyCents).toBe(DEFAULT_DAILY_CAP_CENTS);
    expect(body.defaults).toEqual({ globalDailyCapCents: DEFAULT_DAILY_CAP_CENTS, globalDailyIsDefault: true });
    expect(body.effectiveStatuses).toHaveLength(1);
    expect(body.effectiveStatuses[0]).toMatchObject({ scope: 'global', period: 'day', capCents: DEFAULT_DAILY_CAP_CENTS, isDefault: true });
  });

  it('after the user sets a cap, the default flag clears', async () => {
    const put = await fetch(`${baseUrl}/usage/spend-caps`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'global', period: 'day', capCents: 500 }),
    });
    expect(put.status).toBe(200);
    const body = (await put.json()) as {
      effectiveConfig: { global: { dailyCents: number | null } };
      defaults: { globalDailyIsDefault: boolean };
    };
    expect(body.effectiveConfig.global.dailyCents).toBe(500);
    expect(body.defaults.globalDailyIsDefault).toBe(false);
  });
});
