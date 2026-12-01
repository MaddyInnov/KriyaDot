// SPDX-License-Identifier: Apache-2.0
// OpenMausBot update delta (2026-12-01) — D1 webhook payload field
// filters and D3 per-bot pause/resume. The agent runtime is always
// mocked — zero paid API usage.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRuntime, BotConfig } from '@mvp/agent-runtime';
import {
  evaluateWebhookPayloadFilter,
  parseWebhookPayloadFilter,
  readPayloadField,
  serializeWebhookPayloadFilter,
  validateWebhookPayloadFilter,
} from '../src/webhook-payload-filter.js';
import { RoutineStore, registerRoutineRoutes } from '../src/bot-routines.js';
import { createRoutineWebhookRouter } from '../src/webhooks.js';
import {
  RoutineInboundWebhookStore,
  createRoutineInboundWebhookRouter,
  inboundWebhookBodyErrorHandler,
  registerRoutineInboundWebhookRoutes,
} from '../src/routine-webhook-inbound.js';
import { RoutineHookStore } from '../src/routine-hooks.js';
import { RoutineRunExecutor, RoutineRunStore } from '../src/routine-runs.js';
import { BotPauseRegistry, registerBotPauseRoutes } from '../src/bot-pause.js';

const bots: BotConfig[] = [
  { id: 'worker', name: 'Worker' } as unknown as BotConfig,
  { id: 'helper', name: 'Helper' } as unknown as BotConfig,
];

describe('D1: webhook payload filter (unit)', () => {
  it('validates, serializes and round-trips a filter', () => {
    const f = validateWebhookPayloadFilter({ field: 'pull_request.merged', op: 'equals', value: 'true' });
    expect(f).toEqual({ field: 'pull_request.merged', op: 'equals', value: 'true' });
    expect(parseWebhookPayloadFilter(serializeWebhookPayloadFilter(f))).toEqual(f);
    expect(parseWebhookPayloadFilter('not json')).toBeUndefined();
    expect(parseWebhookPayloadFilter(undefined)).toBeUndefined();
  });

  it('rejects unsafe or malformed filters', () => {
    expect(() => validateWebhookPayloadFilter({ field: '__proto__.x', op: 'exists' })).toThrow(/is not allowed/);
    expect(() => validateWebhookPayloadFilter({ field: 'a.b', op: 'equals' })).toThrow(/value must be a non-empty string/);
    expect(() => validateWebhookPayloadFilter({ field: 'a b', op: 'exists' })).toThrow(/is not allowed/);
    expect(() => validateWebhookPayloadFilter({ field: 'a', op: 'regex' })).toThrow(/op must be/);
    expect(() => validateWebhookPayloadFilter('nope')).toThrow(/must be an object/);
  });

  it('reads dot paths and evaluates equals/contains/exists', () => {
    const payload = { action: 'closed', pull_request: { merged: true, title: 'Fix BUG-12' }, count: 3 };
    expect(readPayloadField(payload, 'pull_request.merged')).toBe(true);
    expect(readPayloadField(payload, 'pull_request.missing')).toBeUndefined();
    expect(evaluateWebhookPayloadFilter({ field: 'pull_request.merged', op: 'equals', value: 'true' }, payload)).toBe(true);
    expect(evaluateWebhookPayloadFilter({ field: 'action', op: 'equals', value: 'opened' }, payload)).toBe(false);
    expect(evaluateWebhookPayloadFilter({ field: 'pull_request.title', op: 'contains', value: 'BUG-' }, payload)).toBe(true);
    expect(evaluateWebhookPayloadFilter({ field: 'count', op: 'equals', value: '3' }, payload)).toBe(true);
    expect(evaluateWebhookPayloadFilter({ field: 'pull_request', op: 'exists' }, payload)).toBe(true);
    expect(evaluateWebhookPayloadFilter({ field: 'nope', op: 'exists' }, payload)).toBe(false);
    // Objects never match equals/contains.
    expect(evaluateWebhookPayloadFilter({ field: 'pull_request', op: 'equals', value: 'x' }, payload)).toBe(false);
  });
});

describe('D1 + D3: HTTP surfaces', () => {
  let dir: string;
  let baseUrl: string;
  let server: { close(cb: () => void): void } | null = null;
  let turnCalls: Array<{ botId: string; message: string }>;
  let aborted: string[];
  let pauseRegistry: BotPauseRegistry;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'omb-delta-'));
    turnCalls = [];
    aborted = [];
    const agentRuntime = {
      runTurn: vi.fn(async (opts: { bot: BotConfig; message: string }) => {
        turnCalls.push({ botId: opts.bot.id, message: opts.message });
        return { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      }),
    } as unknown as AgentRuntime;

    const routineStore = new RoutineStore(dir);
    const inboundStore = new RoutineInboundWebhookStore(dir);
    const runStore = new RoutineRunStore(dir);
    const runExecutor = new RoutineRunExecutor({ runStore, agentRuntime, getBots: () => bots });
    pauseRegistry = new BotPauseRegistry(dir);

    const app = express();
    const ingress = createRoutineInboundWebhookRouter({
      routineStore,
      inboundStore,
      getBots: () => bots,
      runExecutor,
    });
    app.use('/api/webhooks/routine', express.raw({ type: '*/*', limit: '64kb' }), ingress, inboundWebhookBodyErrorHandler);
    app.use(express.json());
    const routinesRouter = express.Router();
    const { triggerStore } = registerRoutineRoutes(routinesRouter, {
      dataDir: dir,
      getBots: () => bots,
      hookStore: new RoutineHookStore(dir),
      getBaseUrls: () => ({ publicBaseUrl: undefined, localPort: 4567 }),
    });
    registerRoutineInboundWebhookRoutes(routinesRouter, {
      routineStore,
      inboundStore,
      getBaseUrls: () => ({ publicBaseUrl: undefined, localPort: 4567 }),
    });
    app.use('/api/routines', routinesRouter);
    app.use(
      '/webhooks/routines',
      createRoutineWebhookRouter({ routineStore, triggerStore, agentRuntime, getBots: () => bots }),
    );
    const pauseRouter = express.Router();
    registerBotPauseRoutes(pauseRouter, {
      registry: pauseRegistry,
      getBot: (id) => bots.find((b) => b.id === id),
      abortBotTurns: (botId) => {
        aborted.push(botId);
        return 1;
      },
    });
    app.use('/api', pauseRouter);

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve()) as unknown as { close(cb: () => void): void };
    });
    const addr = (server as unknown as { address(): AddressInfo }).address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    rmSync(dir, { recursive: true, force: true });
  });

  async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  const settle = () => new Promise((r) => setTimeout(r, 60));

  async function makeRoutine(): Promise<string> {
    const r = await api('POST', '/api/routines', {
      name: 'Hooked',
      botId: 'worker',
      promptTemplate: 'Handle: {{payload}}',
    });
    expect(r.status).toBe(201);
    return r.json.routine.id as string;
  }

  it('legacy trigger: filter set at create; non-matching deliveries are silently dropped', async () => {
    const id = await makeRoutine();
    const bad = await api('POST', `/api/routines/${id}/triggers`, {
      payloadFilter: { field: 'a b', op: 'exists' },
    });
    expect(bad.status).toBe(400);

    const created = await api('POST', `/api/routines/${id}/triggers`, {
      payloadFilter: { field: 'action', op: 'equals', value: 'closed' },
    });
    expect(created.status).toBe(201);
    expect(created.json.trigger.payloadFilter).toEqual({ field: 'action', op: 'equals', value: 'closed' });
    const trigger = created.json.trigger;
    const headers = { 'x-webhook-secret': trigger.secret as string };

    const dropped = await api('POST', `/webhooks/routines/${trigger.id}`, { action: 'opened' }, headers);
    expect(dropped.status).toBe(202);
    expect(dropped.json).toMatchObject({ ok: true, filtered: true });
    await settle();
    expect(turnCalls).toHaveLength(0);

    const fired = await api('POST', `/webhooks/routines/${trigger.id}`, { action: 'closed' }, headers);
    expect(fired.status).toBe(202);
    expect(fired.json).toMatchObject({ ok: true, accepted: true });
    await settle();
    expect(turnCalls).toHaveLength(1);

    // PATCH can clear the filter; then everything fires again.
    const patched = await api('PATCH', `/api/routines/${id}/triggers/${trigger.id}`, { payloadFilter: null });
    expect(patched.status).toBe(200);
    expect(patched.json.trigger.payloadFilter).toBeUndefined();
    const again = await api('POST', `/webhooks/routines/${trigger.id}`, { action: 'opened' }, headers);
    expect(again.json).toMatchObject({ ok: true, accepted: true });
  });

  it('inbound trigger: filter drops non-matching deliveries before any run record', async () => {
    const id = await makeRoutine();
    const created = await api('POST', `/api/routines/${id}/inbound-webhooks`, {
      payloadFilter: { field: 'deploy.env', op: 'equals', value: 'prod' },
    });
    expect(created.status).toBe(201);
    expect(created.json.trigger.payloadFilter).toEqual({ field: 'deploy.env', op: 'equals', value: 'prod' });
    const token = created.json.token as string;

    const dropped = await api('POST', `/api/webhooks/routine/${token}`, { deploy: { env: 'staging' } });
    expect(dropped.status).toBe(202);
    expect(dropped.json).toMatchObject({ ok: true, filtered: true });
    await settle();
    expect(turnCalls).toHaveLength(0);

    const fired = await api('POST', `/api/webhooks/routine/${token}`, { deploy: { env: 'prod' } });
    expect(fired.status).toBe(202);
    expect(fired.json).toMatchObject({ ok: true, accepted: true });
    await settle();
    expect(turnCalls).toHaveLength(1);
  });

  it('D3: pause/resume lifecycle — state persists, pause aborts live turns, unknown bot 404s', async () => {
    expect((await api('POST', '/api/bots/ghost/pause')).status).toBe(404);

    const paused = await api('POST', '/api/bots/worker/pause', { reason: 'sidebar' });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ ok: true, botId: 'worker', paused: true, reason: 'sidebar', abortedTurns: 1 });
    expect(aborted).toEqual(['worker']);
    expect(pauseRegistry.isPaused('worker')).toBe(true);
    expect(pauseRegistry.isPaused('helper')).toBe(false);

    const listed = await api('GET', '/api/bots-paused');
    expect(listed.json.paused).toHaveLength(1);
    expect(listed.json.paused[0].botId).toBe('worker');

    // Idempotent: a second pause keeps the original record.
    const again = await api('POST', '/api/bots/worker/pause', { reason: 'other' });
    expect(again.json.pausedAt).toBe(paused.json.pausedAt);
    expect(again.json.reason).toBe('sidebar');

    const resumed = await api('POST', '/api/bots/worker/resume');
    expect(resumed.json).toMatchObject({ ok: true, botId: 'worker', paused: false });
    expect(pauseRegistry.isPaused('worker')).toBe(false);
    expect((await api('GET', '/api/bots-paused')).json.paused).toHaveLength(0);

    const state = await api('GET', '/api/bots/worker/pause-state');
    expect(state.json.resumedAt).toBeGreaterThan(0);
  });
});
