// SPDX-License-Identifier: Apache-2.0
// H5 file-checkpoint HTTP routes: list snapshots for a file, roll back
// over HTTP (bytes restored; create undone), and the honest 409 for a
// metadata-only checkpoint. Real HTTP against a real FileCheckpointStore
// and a real workspace dir; zero paid API usage.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileCheckpointStore } from '@mvp/agent-runtime';
import { registerFileCheckpointRoutes } from '../src/file-checkpoint-routes.js';

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

let store: FileCheckpointStore;
let workspace: string;
const audits: Array<{ action: string; fields: unknown }> = [];

let server: { close(cb: () => void): void } | undefined;
let baseUrl = '';

beforeEach(async () => {
  audits.length = 0;
  const dataDir = tempDir('fc-routes-data-');
  workspace = tempDir('fc-routes-ws-');
  store = new FileCheckpointStore(dataDir);
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerFileCheckpointRoutes(router, {
    store,
    resolveWorkspaceRoot: () => workspace,
    audit: (action, fields) => void audits.push({ action, fields }),
  });
  app.use('/api/file-checkpoints', router);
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
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('file-checkpoint routes', () => {
  it('lists checkpoints for a file and rolls back by id over HTTP', async () => {
    const file = join(workspace, 'doc.txt');
    writeFileSync(file, 'original');
    const cp = store.snapshotPath(workspace, file, { tool: 'write_file', botId: 'bot-1' });
    writeFileSync(file, 'agent edit');

    const list = await api('/api/file-checkpoints?path=doc.txt');
    expect(list.status).toBe(200);
    const checkpoints = list.body.checkpoints as Array<Record<string, unknown>>;
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({ id: cp.id, path: 'doc.txt', tool: 'write_file', kind: 'bytes', rollbackAvailable: true });
    // List payloads never carry the stored bytes.
    expect(JSON.stringify(list.body)).not.toContain('original');

    const rb = await api('/api/file-checkpoints/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: cp.id }),
    });
    expect(rb.status).toBe(200);
    expect((rb.body.result as Record<string, unknown>).action).toBe('restored-bytes');
    expect(readFileSync(file, 'utf8')).toBe('original');
    expect(audits.map((a) => a.action)).toContain('file_checkpoint.rolled_back');
  });

  it('rolls back the latest checkpoint by path; a create rollback deletes the file', async () => {
    const file = join(workspace, 'fresh.txt');
    store.snapshotPath(workspace, file, { tool: 'write_file' }); // absent marker
    writeFileSync(file, 'created by agent');
    const rb = await api('/api/file-checkpoints/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'fresh.txt' }),
    });
    expect(rb.status).toBe(200);
    expect((rb.body.result as Record<string, unknown>).action).toBe('deleted-file');
    expect(existsSync(file)).toBe(false);
  });

  it('answers 404 for unknown ids and 400 for a rollback with no target', async () => {
    const missing = await api('/api/file-checkpoints/99999');
    expect(missing.status).toBe(404);
    const badRollback = await api('/api/file-checkpoints/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 99999 }),
    });
    expect(badRollback.status).toBe(404);
    const noTarget = await api('/api/file-checkpoints/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(noTarget.status).toBe(400);
  });

  it('metadata-only rollback over HTTP returns 409 with the reason', async () => {
    // Rebuild the app against a small-cap store.
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    const capped = new FileCheckpointStore(tempDir('fc-routes-data-'), { policy: { maxFileBytes: 4 } });
    const file = join(workspace, 'big.txt');
    writeFileSync(file, 'much larger than four bytes');
    const cp = capped.snapshotPath(workspace, file, { tool: 'write_file' });
    writeFileSync(file, 'agent clobbered it');
    const app = express();
    app.use(express.json());
    const router = express.Router();
    registerFileCheckpointRoutes(router, { store: capped, resolveWorkspaceRoot: () => workspace });
    app.use('/api/file-checkpoints', router);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => resolve()) as unknown as { close(cb: () => void): void };
    });
    const port = (server as unknown as { address(): { port: number } }).address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    try {
      const rb = await api('/api/file-checkpoints/rollback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: cp.id }),
      });
      expect(rb.status).toBe(409);
      expect(rb.body.ok).toBe(false);
      expect(String(rb.body.error)).toMatch(/metadata-only/);
      expect(readFileSync(file, 'utf8')).toBe('agent clobbered it'); // untouched
    } finally {
      capped.close();
    }
  });
});
