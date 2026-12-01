// SPDX-License-Identifier: Apache-2.0
// H5 file-checkpoint routes: list the pre-write snapshots the agent's
// file tools took, and roll a file back to any of them.
//
//   GET  /file-checkpoints?botId=&path=&limit=
//        → checkpoints for one file (path given) or the workspace's
//          recent checkpoints (no path). botId selects a per-bot
//          workspace; omitted = the shared workspace.
//   GET  /file-checkpoints/:id
//        → one checkpoint's metadata (never its stored bytes).
//   POST /file-checkpoints/rollback   { id } | { path, botId? }
//        → roll back to a checkpoint id, or to the newest checkpoint
//          for a path. The rollback itself snapshots the state it
//          overwrites, so it is undoable. A metadata-only checkpoint
//          (file exceeded the snapshot size cap) answers 409 with the
//          honest reason — nothing on disk changes.
//
// MOUNT POINT (index.ts):
//   const fileCheckpointRouter = express.Router();
//   registerFileCheckpointRoutes(fileCheckpointRouter, {
//     store: fileCheckpointStore, // from buildToolRegistry()
//     resolveWorkspaceRoot: (botId) => ...,
//     audit: (action, fields) => governance.audit(action, fields),
//   });
//   app.use('/api/file-checkpoints', fileCheckpointRouter);
//
// These are explicit user-initiated HTTP actions (recovering from an
// agent edit), not model tool calls — the agent has NO tool surface
// that reaches the checkpoint store (that is the point of H5).

import type { Request, Response, Router } from 'express';
import {
  serializeCheckpoint,
  type FileCheckpointStore,
  type RollbackResult,
} from '@mvp/agent-runtime';

export interface FileCheckpointRouteDeps {
  store: FileCheckpointStore;
  /** Resolve the workspace root for a bot id (undefined = shared workspace). */
  resolveWorkspaceRoot: (botId?: string) => string;
  audit?: (action: string, fields: Record<string, unknown>) => void;
}

function errorBody(error: string, detail?: string): Record<string, unknown> {
  return detail ? { ok: false, error, detail } : { ok: false, error };
}

export function registerFileCheckpointRoutes(router: Router, deps: FileCheckpointRouteDeps): void {
  const botIdOf = (req: Request): string | undefined => {
    const raw = req.query.botId ?? (req.body as Record<string, unknown> | undefined)?.botId;
    return typeof raw === 'string' && raw ? raw : undefined;
  };

  // GET /file-checkpoints — list for one file, or recent for the workspace.
  router.get('/', (req: Request, res: Response) => {
    try {
      const root = deps.resolveWorkspaceRoot(botIdOf(req));
      const path = typeof req.query.path === 'string' && req.query.path ? req.query.path : undefined;
      const limitRaw = Number(req.query.limit);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : undefined;
      const entries = path
        ? deps.store.listForFile(root, path, limit ?? 200)
        : deps.store.listRecent({ workspaceRoot: root, limit: limit ?? 100 });
      res.json({ ok: true, checkpoints: entries.map(serializeCheckpoint) });
    } catch (err) {
      res.status(500).json(errorBody('failed to list checkpoints', err instanceof Error ? err.message : String(err)));
    }
  });

  // GET /file-checkpoints/:id — one checkpoint's metadata.
  router.get('/:id', (req: Request, res: Response) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      res.status(400).json(errorBody('checkpoint id must be a positive integer'));
      return;
    }
    const entry = deps.store.get(id);
    if (!entry) {
      res.status(404).json(errorBody(`checkpoint ${id} not found`));
      return;
    }
    res.json({ ok: true, checkpoint: serializeCheckpoint(entry) });
  });

  // POST /file-checkpoints/rollback — { id } or { path, botId? }.
  router.post('/rollback', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      let result: RollbackResult;
      if (typeof body.id === 'number') {
        result = deps.store.rollback(body.id);
      } else if (typeof body.path === 'string' && body.path) {
        const root = deps.resolveWorkspaceRoot(botIdOf(req));
        result = deps.store.rollbackLatest(root, body.path);
      } else {
        res.status(400).json(errorBody('rollback needs { id } or { path }'));
        return;
      }
      deps.audit?.('file_checkpoint.rolled_back', {
        checkpointId: result.restoredId,
        preRollbackCheckpointId: result.preRollbackCheckpointId,
        path: result.relPath,
        action: result.action,
        ok: result.ok,
      });
      if (!result.ok) {
        // Metadata-only checkpoint: honest refusal, nothing changed.
        res.status(409).json({ ok: false, error: result.reason ?? 'rollback unavailable', result });
        return;
      }
      res.json({ ok: true, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = /not found|no checkpoints recorded/.test(message) ? 404 : 500;
      res.status(status).json(errorBody('rollback failed', message));
    }
  });
}
