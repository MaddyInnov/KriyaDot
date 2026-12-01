// SPDX-License-Identifier: Apache-2.0
// H3 version-history HTTP routes: list history, fetch one version with
// content, and roll back (restore as a NEW version — history stays
// append-only). Real HTTP against a real UserSkillStore; zero paid API
// usage.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UserSkillStore } from '@mvp/agent-runtime';
import type { BotConfig } from '@mvp/agent-runtime';
import { createSkillStoreRouter } from '../src/skill-store-routes.js';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'skill-history-routes-'));
}

let store: UserSkillStore;
const audits: Array<{ action: string; fields: unknown }> = [];
const bots: BotConfig[] = [
  { id: 'bot-a', name: 'Bot A', description: 'd', systemPrompt: 'p', provider: 'groq', model: 'm', skills: [], tools: [], mcpServers: [] },
];

let server: { close(cb: () => void): void } | undefined;
let baseUrl = '';

beforeEach(async () => {
  audits.length = 0;
  const dataDir = tempDir();
  store = new UserSkillStore(dataDir, join(dataDir, 'skills'), {});
  const app = express();
  app.use(express.json());
  app.use(
    '/api/skills',
    createSkillStoreRouter({
      store,
      audit: (action, fields) => void audits.push({ action, fields }),
      getApprovalStatus: () => undefined,
      getBot: (id) => bots.find((b) => b.id === id),
      getBotSkills: () => [],
      setBotSkills: (_id, skills) => skills,
      seedSkillNames: () => [],
    }),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve()) as unknown as { close(cb: () => void): void };
  });
  const port = (server as unknown as { address(): { port: number } }).address().port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  store.close();
});

async function api(path: string, init?: RequestInit) {
  const res = await fetch(baseUrl + path, init);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

const post = (path: string, data?: unknown) =>
  api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });
const patch = (path: string, data?: unknown) =>
  api(path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: data === undefined ? undefined : JSON.stringify(data) });

interface HistoryEntryDto {
  seq: number;
  version: string;
  author: string;
  changelog: string;
  sha256: string;
  content?: string;
  rollbackOf?: number;
}

describe('H3 skill history routes', () => {
  it('records versions for create + PATCH and serves them back', async () => {
    const created = await post('/api/skills', {
      name: 'hist-skill',
      description: 'd',
      instructions: 'first body',
      changelog: 'Born here.',
    });
    expect(created.status).toBe(201);

    const updated = await patch('/api/skills/hist-skill', { instructions: 'second body' });
    expect(updated.status).toBe(200);
    expect((updated.body.skill as { version: string }).version).toBe('1.0.1');

    const hist = await api('/api/skills/hist-skill/history');
    expect(hist.status).toBe(200);
    const entries = hist.body.history as HistoryEntryDto[];
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ seq: 1, version: '1.0.0', author: 'human', changelog: 'Born here.' });
    expect(entries[0]!.content).toBeUndefined(); // list view stays light
    expect(entries[1]).toMatchObject({ seq: 2, version: '1.0.1', author: 'human' });
    expect(entries[1]!.changelog).toContain('Content updated:');

    const one = await api('/api/skills/hist-skill/history/1');
    expect(one.status).toBe(200);
    const v1 = one.body.version as HistoryEntryDto;
    expect(v1.content).toContain('first body');
    expect(v1.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rolls back as a NEW version and the skill serves the restored content', async () => {
    await post('/api/skills', { name: 'rb-skill', description: 'd', instructions: 'good body' });
    await patch('/api/skills/rb-skill', { instructions: 'bad body' });

    const rb = await post('/api/skills/rb-skill/rollback', { seq: 1 });
    expect(rb.status).toBe(200);
    expect((rb.body.skill as { version: string }).version).toBe('1.0.2');
    expect((rb.body.version as HistoryEntryDto).rollbackOf).toBe(1);
    expect(audits.map((a) => a.action)).toContain('skill.rolled_back');

    const detail = await api('/api/skills/rb-skill');
    expect((detail.body.skill as { content?: string }).content).toContain('good body');

    const hist = await api('/api/skills/rb-skill/history');
    const entries = hist.body.history as HistoryEntryDto[];
    expect(entries).toHaveLength(3); // append-only: the bad version is still there
    expect(entries[1]!.version).toBe('1.0.1');
    expect(entries[2]).toMatchObject({ version: '1.0.2', rollbackOf: 1 });
  });

  it('404s unknown skills/seqs and 400s a missing seq', async () => {
    expect((await api('/api/skills/ghost/history')).status).toBe(404);
    await post('/api/skills', { name: 'err-skill', description: 'd', instructions: 'x' });
    expect((await api('/api/skills/err-skill/history/42')).status).toBe(404);
    expect((await api('/api/skills/err-skill/history/abc')).status).toBe(400);
    expect((await post('/api/skills/err-skill/rollback', {})).status).toBe(400);
    expect((await post('/api/skills/err-skill/rollback', { seq: 42 })).status).toBe(404);
  });
});
