// SPDX-License-Identifier: Apache-2.0
// H5 file checkpoints: pre-write snapshots of agent file edits with
// rollback. Covers the spec matrix:
//   (a) edit → checkpoint holds prior bytes; rollback restores byte-for-byte
//   (b) create → rollback removes the file
//   (c) rollback-of-rollback (rollback itself checkpoints)
//   (d) retention pruning drops oldest beyond caps, never the newest,
//       and never anything younger than the pruning floor
//   (e) oversized file → metadata-only checkpoint, honest rollback refusal
//   (f) snapshots survive restart (disk-backed store, reopen + rollback)
//   (g) the agent cannot reach the store through its confined file tools
// Plus tool-seam tests: write_file / edit / patch route through the hook.
// Zero paid API usage; everything runs on tmp dirs.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FileCheckpointStore,
  fileCheckpointDbPath,
  type FileCheckpointPolicy,
} from '../src/file-checkpoints.js';
import { confineRealpath } from '../src/confine.js';
import { createBuiltInTools } from '../src/tools/builtin.js';
import { createCodingTools } from '../src/tools/coding.js';
import type { ToolContext, ToolDefinition } from '../src/types.js';

const CTX: ToolContext = { sessionId: 'sess-1', botId: 'bot-1' };

const stores: FileCheckpointStore[] = [];
function tempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}
function makeStore(
  dataDir: string,
  opts?: { policy?: Partial<FileCheckpointPolicy>; now?: () => number },
): FileCheckpointStore {
  const s = new FileCheckpointStore(dataDir, opts);
  stores.push(s);
  return s;
}
afterEach(() => {
  while (stores.length) {
    try {
      stores.pop()!.close();
    } catch {
      // already closed
    }
  }
});

/** Store with the pruning floor disabled so caps assert immediately. */
const NO_FLOOR: Partial<FileCheckpointPolicy> = { minAgeMs: 0 };

describe('FileCheckpointStore', () => {
  it('(a) edit: checkpoint holds prior bytes; rollback restores them byte-for-byte', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    const file = join(ws, 'bin.dat');
    const prior = Buffer.from([0x00, 0xff, 0x10, 0x80, 0x61, 0x0a, 0x00, 0xfe]);
    writeFileSync(file, prior);

    const entry = store.snapshotPath(ws, file, { tool: 'write_file', sessionId: 's', botId: 'b' });
    expect(entry.kind).toBe('bytes');
    expect(entry.size).toBe(prior.length);
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(store.get(entry.id)!.content!.equals(prior)).toBe(true);

    writeFileSync(file, 'agent overwrote this');
    const res = store.rollback(entry.id);
    expect(res.ok).toBe(true);
    expect(res.action).toBe('restored-bytes');
    expect(readFileSync(file).equals(prior)).toBe(true);
  });

  it('(b) create: checkpoint is an absent-marker; rollback removes the file', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    const file = join(ws, 'new.txt');

    const entry = store.snapshotPath(ws, file, { tool: 'write_file' });
    expect(entry.kind).toBe('absent');
    expect(entry.size).toBeNull();

    writeFileSync(file, 'created by the agent');
    const res = store.rollbackLatest(ws, 'new.txt');
    expect(res.ok).toBe(true);
    expect(res.action).toBe('deleted-file');
    expect(existsSync(file)).toBe(false);
  });

  it('(c) rollback-of-rollback: rollback snapshots the state it overwrites', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    const file = join(ws, 'a.txt');
    writeFileSync(file, 'v1');
    const cp = store.snapshotPath(ws, file, { tool: 'edit' });
    writeFileSync(file, 'v2');

    const r1 = store.rollback(cp.id);
    expect(readFileSync(file, 'utf8')).toBe('v1');
    // The rollback created a checkpoint of 'v2' — rolling back THAT one
    // must restore 'v2' (undo of undo).
    const pre = store.get(r1.preRollbackCheckpointId)!;
    expect(pre.tool).toBe('rollback');
    expect(pre.rollbackOf).toBe(cp.id);
    expect(pre.content!.toString('utf8')).toBe('v2');
    const r2 = store.rollback(pre.id);
    expect(r2.ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('v2');
  });

  it('(d) retention: per-file cap drops oldest, keeps newest; floor protects the young', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    let now = 1_000_000_000_000;
    const store = makeStore(dataDir, {
      now: () => now,
      policy: { ...NO_FLOOR, maxPerFile: 3, maxTotalBytes: Number.MAX_SAFE_INTEGER, maxAgeMs: Number.MAX_SAFE_INTEGER },
    });
    const file = join(ws, 'f.txt');
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) {
      writeFileSync(file, `content-${i}`);
      ids.push(store.snapshotPath(ws, file, { tool: 'edit' }).id);
      now += 1_000;
    }
    const remaining = store.listForFile(ws, 'f.txt').map((e) => e.id);
    expect(remaining).toEqual([ids[5], ids[4], ids[3]]); // newest 3, newest first
    expect(store.get(ids[0]!)).toBeUndefined();

    // Floor: with a 1-hour floor and a 1-per-file cap, young checkpoints
    // are NOT pruned even though the cap is exceeded.
    const dataDir2 = tempRoot('fc-data-');
    const ws2 = tempRoot('fc-ws-');
    const floored = makeStore(dataDir2, {
      now: () => now,
      policy: { minAgeMs: 3_600_000, maxPerFile: 1, maxTotalBytes: Number.MAX_SAFE_INTEGER, maxAgeMs: Number.MAX_SAFE_INTEGER },
    });
    const file2 = join(ws2, 'g.txt');
    writeFileSync(file2, 'x');
    floored.snapshotPath(ws2, file2, { tool: 'edit' });
    floored.snapshotPath(ws2, file2, { tool: 'edit' });
    expect(floored.listForFile(ws2, 'g.txt')).toHaveLength(2);
  });

  it('(d2) retention: total-bytes cap drops oldest content first', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir, {
      policy: { ...NO_FLOOR, maxPerFile: 1_000, maxTotalBytes: 25, maxAgeMs: Number.MAX_SAFE_INTEGER },
    });
    const file = join(ws, 'f.txt');
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      writeFileSync(file, `0123456789-${i}`); // 12 bytes each
      ids.push(store.snapshotPath(ws, file, { tool: 'edit' }).id);
    }
    // 4 × 12 = 48 > 25 → oldest dropped until ≤ 25 (2 remain = 24 bytes).
    expect(store.stats().contentBytes).toBeLessThanOrEqual(25);
    expect(store.get(ids[0]!)).toBeUndefined();
    expect(store.get(ids[3]!)).toBeDefined(); // newest survives
  });

  it('(d3) retention: age cap drops checkpoints past maxAge', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    let now = 1_000_000_000_000;
    const store = makeStore(dataDir, {
      now: () => now,
      policy: { ...NO_FLOOR, maxAgeMs: 10_000, maxPerFile: 1_000, maxTotalBytes: Number.MAX_SAFE_INTEGER },
    });
    const file = join(ws, 'f.txt');
    writeFileSync(file, 'old');
    const old = store.snapshotPath(ws, file, { tool: 'edit' });
    now += 20_000; // past maxAge
    writeFileSync(file, 'new');
    store.snapshotPath(ws, file, { tool: 'edit' }); // triggers prune
    expect(store.get(old.id)).toBeUndefined();
    expect(store.listForFile(ws, 'f.txt')).toHaveLength(1);
  });

  it('(e) oversized file: metadata-only checkpoint; rollback refuses honestly', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir, { policy: { maxFileBytes: 8 } });
    const file = join(ws, 'big.bin');
    writeFileSync(file, Buffer.alloc(64, 0xab));

    const entry = store.snapshotPath(ws, file, { tool: 'write_file' });
    expect(entry.kind).toBe('metadata-only');
    expect(entry.size).toBe(64);
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(store.get(entry.id)!.content).toBeUndefined();

    writeFileSync(file, Buffer.alloc(64, 0xcd));
    const res = store.rollback(entry.id);
    expect(res.ok).toBe(false);
    expect(res.action).toBe('none');
    expect(res.reason).toMatch(/metadata-only/);
    expect(res.reason).toMatch(/size cap/);
    // The file was NOT touched by the refused rollback.
    expect(readFileSync(file).equals(Buffer.alloc(64, 0xcd))).toBe(true);
  });

  it('(f) snapshots survive restart: reopen the store and roll back', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const file = join(ws, 'keep.txt');
    writeFileSync(file, 'before');
    const first = makeStore(dataDir);
    const entry = first.snapshotPath(ws, file, { tool: 'edit' });
    first.close();
    stores.splice(stores.indexOf(first), 1);

    writeFileSync(file, 'after');
    const reopened = makeStore(dataDir);
    const res = reopened.rollback(entry.id);
    expect(res.ok).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('before');
  });

  it('(g) the checkpoint DB is outside agent reach (workspace confinement)', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    expect(store.dbPath).toBe(fileCheckpointDbPath(dataDir));
    expect(store.dbPath.startsWith(ws + sep)).toBe(false);
    // Agent file tools resolve paths through confineRealpath against the
    // workspace; the DB path relative to a workspace must throw.
    const rel = relative(ws, store.dbPath);
    expect(() => confineRealpath(ws, rel)).toThrow(/escapes workspace/);
    // And the store exposes no delete/update surface to call.
    const proto = Object.getOwnPropertyNames(FileCheckpointStore.prototype) as string[];
    for (const banned of ['delete', 'remove', 'update', 'truncate', 'clear']) {
      expect(proto).not.toContain(banned);
    }
  });

  it('indexes by workspace/path/session/bot for the "what did the agent change" view', () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    const file = join(ws, 'sub', 'n.txt');
    const entry = store.snapshotPath(ws, file, { tool: 'patch', sessionId: 'sess-9', botId: 'bot-9' });
    expect(entry.relPath).toBe('sub/n.txt');
    expect(entry.sessionId).toBe('sess-9');
    expect(entry.botId).toBe('bot-9');
    expect(entry.tool).toBe('patch');
    expect(store.listRecent({ workspaceRoot: ws })[0]!.id).toBe(entry.id);
  });
});

describe('tool seam (write_file / edit / patch)', () => {
  function toolByName(tools: ToolDefinition[], name: string): ToolDefinition {
    const t = tools.find((x) => x.name === name);
    expect(t).toBeDefined();
    return t!;
  }

  it('write_file snapshots prior state; store rollback undoes the agent write', async () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    writeFileSync(join(ws, 'doc.txt'), 'human original');
    const tools = createBuiltInTools({ workspaceDir: ws, checkpoints: store });
    await toolByName(tools, 'write_file').handler({ path: 'doc.txt', content: 'agent rewrite' }, CTX);
    expect(readFileSync(join(ws, 'doc.txt'), 'utf8')).toBe('agent rewrite');

    const list = store.listForFile(ws, 'doc.txt');
    expect(list).toHaveLength(1);
    expect(list[0]!.tool).toBe('write_file');
    expect(list[0]!.sessionId).toBe('sess-1');
    expect(list[0]!.botId).toBe('bot-1');
    const res = store.rollbackLatest(ws, 'doc.txt');
    expect(res.ok).toBe(true);
    expect(readFileSync(join(ws, 'doc.txt'), 'utf8')).toBe('human original');
  });

  it('write_file create is checkpointed as absent; rollback deletes the created file', async () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    const tools = createBuiltInTools({ workspaceDir: ws, checkpoints: store });
    await toolByName(tools, 'write_file').handler({ path: 'fresh.txt', content: 'brand new' }, CTX);
    expect(existsSync(join(ws, 'fresh.txt'))).toBe(true);
    const res = store.rollbackLatest(ws, 'fresh.txt');
    expect(res.action).toBe('deleted-file');
    expect(existsSync(join(ws, 'fresh.txt'))).toBe(false);
  });

  it('edit tool snapshots before replacing text', async () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    writeFileSync(join(ws, 'code.txt'), 'alpha beta');
    const tools = createCodingTools({ workspaceDir: ws, checkpoints: store, postEdit: false });
    await toolByName(tools, 'edit').handler({ path: 'code.txt', oldText: 'beta', newText: 'gamma' }, CTX);
    expect(readFileSync(join(ws, 'code.txt'), 'utf8')).toBe('alpha gamma');
    const list = store.listForFile(ws, 'code.txt');
    expect(list).toHaveLength(1);
    expect(list[0]!.tool).toBe('edit');
    store.rollbackLatest(ws, 'code.txt');
    expect(readFileSync(join(ws, 'code.txt'), 'utf8')).toBe('alpha beta');
  });

  it('patch tool snapshots modified AND deleted files', async () => {
    const dataDir = tempRoot('fc-data-');
    const ws = tempRoot('fc-ws-');
    const store = makeStore(dataDir);
    writeFileSync(join(ws, 'notes.txt'), ['line one', 'line two', 'line three'].join('\n'));
    writeFileSync(join(ws, 'gone.txt'), 'to be deleted');
    const tools = createCodingTools({ workspaceDir: ws, checkpoints: store, postEdit: false });
    const diff = [
      '--- a/notes.txt',
      '+++ b/notes.txt',
      '@@ -1,3 +1,3 @@',
      ' line one',
      '-line two',
      '+line 2',
      ' line three',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-to be deleted',
    ].join('\n');
    await toolByName(tools, 'patch').handler({ diff }, CTX);
    expect(existsSync(join(ws, 'gone.txt'))).toBe(false);
    expect(store.listForFile(ws, 'notes.txt')[0]!.tool).toBe('patch');
    // The patch-delete was checkpointed with full bytes — rollback restores it.
    const del = store.listForFile(ws, 'gone.txt');
    expect(del).toHaveLength(1);
    expect(del[0]!.kind).toBe('bytes');
    store.rollback(del[0]!.id);
    expect(readFileSync(join(ws, 'gone.txt'), 'utf8')).toBe('to be deleted');
    store.rollbackLatest(ws, 'notes.txt');
    expect(readFileSync(join(ws, 'notes.txt'), 'utf8')).toContain('line two');
  });

  it('without a checkpoint store wired, the tools behave exactly as before', async () => {
    const ws = tempRoot('fc-ws-');
    const tools = createBuiltInTools({ workspaceDir: ws });
    await toolByName(tools, 'write_file').handler({ path: 'x.txt', content: 'plain' }, CTX);
    expect(readFileSync(join(ws, 'x.txt'), 'utf8')).toBe('plain');
  });
});
