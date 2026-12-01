// SPDX-License-Identifier: Apache-2.0
// Per-bot pause / resume (D3, OpenMausBot v0.1.160 delta).
//
// The global pause (system-pause.ts, W14d) stops ALL new agent work;
// this is the per-bot version the upstream added in v0.1.160 ("pause
// individual bots from the sidebar"). Pausing one bot:
//   - refuses NEW chat turns for that bot with a clear paused notice
//     (routes.ts, beside the global-pause check),
//   - holds that bot's scheduled routine fires — each held occurrence
//     is recorded as a missed run with the reason (routine-schedules.ts
//     consults the isBotPaused gate), and
//   - aborts that bot's currently-running chat turns immediately
//     (upstream: "its current task finishes, and no new tasks start" —
//     we go one step further and stop the live turn, which is what the
//     sidebar pause means to a user watching it work).
// Other bots are unaffected. State lives in <dataDir>/bot-pause.db
// (node:sqlite) so a pause survives restarts. Pause/resume are
// audit-logged with the actor by the route layer.

import express from 'express';
import type { Request, Response } from 'express';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '@mvp/agent-runtime';
import { resolvePrincipal } from './principal.js';

export interface BotPauseState {
  botId: string;
  paused: boolean;
  pausedAt: number | null;
  pausedBy: string | null;
  reason: string | null;
  resumedAt: number | null;
  resumedBy: string | null;
}

const notPaused = (botId: string): BotPauseState => ({
  botId,
  paused: false,
  pausedAt: null,
  pausedBy: null,
  reason: null,
  resumedAt: null,
  resumedBy: null,
});

interface BotPauseRow {
  bot_id: string;
  paused: number;
  paused_at: number | null;
  paused_by: string | null;
  reason: string | null;
  resumed_at: number | null;
  resumed_by: string | null;
}

function rowToState(row: BotPauseRow): BotPauseState {
  return {
    botId: row.bot_id,
    paused: row.paused === 1,
    pausedAt: row.paused_at,
    pausedBy: row.paused_by,
    reason: row.reason,
    resumedAt: row.resumed_at,
    resumedBy: row.resumed_by,
  };
}

export class BotPauseRegistry {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = openDb(join(dataDir, 'bot-pause.db'));
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS bot_pause (
        bot_id TEXT PRIMARY KEY,
        paused INTEGER NOT NULL DEFAULT 0,
        paused_at INTEGER,
        paused_by TEXT,
        reason TEXT,
        resumed_at INTEGER,
        resumed_by TEXT
      );
    `);
  }

  state(botId: string): BotPauseState {
    const row = this.db.prepare('SELECT * FROM bot_pause WHERE bot_id = ?').get(botId) as unknown as
      | BotPauseRow
      | undefined;
    return row ? rowToState(row) : notPaused(botId);
  }

  isPaused(botId: string): boolean {
    return this.state(botId).paused;
  }

  /** All currently-paused bots (sidebar badges / status surfaces). */
  listPaused(): BotPauseState[] {
    const rows = this.db
      .prepare('SELECT * FROM bot_pause WHERE paused = 1 ORDER BY paused_at ASC')
      .all() as unknown as BotPauseRow[];
    return rows.map(rowToState);
  }

  pause(botId: string, actor: string, reason?: string, now = Date.now()): BotPauseState {
    const cur = this.state(botId);
    if (cur.paused) return cur; // idempotent: keep the original pause record
    this.db
      .prepare(
        `INSERT INTO bot_pause (bot_id, paused, paused_at, paused_by, reason, resumed_at, resumed_by)
         VALUES (?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET paused = 1, paused_at = excluded.paused_at,
           paused_by = excluded.paused_by, reason = excluded.reason`,
      )
      .run(botId, now, actor.slice(0, 128), reason ? reason.slice(0, 300) : null, cur.resumedAt, cur.resumedBy);
    return this.state(botId);
  }

  resume(botId: string, actor: string, now = Date.now()): BotPauseState {
    const cur = this.state(botId);
    if (!cur.paused) return cur;
    this.db
      .prepare(
        `INSERT INTO bot_pause (bot_id, paused, paused_at, paused_by, reason, resumed_at, resumed_by)
         VALUES (?, 0, NULL, NULL, NULL, ?, ?)
         ON CONFLICT(bot_id) DO UPDATE SET paused = 0, paused_at = NULL, paused_by = NULL,
           reason = NULL, resumed_at = excluded.resumed_at, resumed_by = excluded.resumed_by`,
      )
      .run(botId, now, actor.slice(0, 128));
    return this.state(botId);
  }
}

/** The gate shape the scheduler accepts: `(botId) => boolean`. */
export function botPauseGate(registry: BotPauseRegistry): (botId: string) => boolean {
  return (botId) => registry.isPaused(botId);
}

export const BOT_PAUSED_MESSAGE =
  'This bot is paused — new work for it is on hold. Resume it from the sidebar or Settings to continue.';

// ---------------------------------------------------------------------------
// HTTP surface (mounted under /api):
//   POST /bots/:id/pause    { reason? } → pause + abort live turns
//   POST /bots/:id/resume               → resume
//   GET  /bots/:id/pause-state          → this bot's state
//   GET  /bots-paused                   → every paused bot
// ---------------------------------------------------------------------------

export interface BotPauseRouteDeps {
  registry: BotPauseRegistry;
  getBot: (botId: string) => { id: string; name: string } | undefined;
  /** Abort the bot's live chat turns; returns how many were aborted. */
  abortBotTurns: (botId: string) => number;
  audit?: (action: string, fields: { actor?: string; toolName?: string; detail?: unknown }) => void;
}

function actorOf(req: Request): string {
  return resolvePrincipal(req, {})?.userId ?? 'user';
}

export function registerBotPauseRoutes(router: express.Router, deps: BotPauseRouteDeps): void {
  const r = express.Router();

  r.get('/bots-paused', (_req: Request, res: Response) => {
    res.json({ ok: true, paused: deps.registry.listPaused() });
  });

  r.get('/bots/:id/pause-state', (req: Request, res: Response) => {
    const bot = deps.getBot(req.params.id);
    if (!bot) {
      res.status(404).json({ error: `Unknown bot: "${req.params.id}"` });
      return;
    }
    res.json({ ok: true, ...deps.registry.state(bot.id) });
  });

  r.post('/bots/:id/pause', (req: Request, res: Response) => {
    const bot = deps.getBot(req.params.id);
    if (!bot) {
      res.status(404).json({ error: `Unknown bot: "${req.params.id}"` });
      return;
    }
    const actor = actorOf(req);
    const reasonRaw = (req.body as { reason?: unknown } | undefined)?.reason;
    const reason = typeof reasonRaw === 'string' && reasonRaw.trim() ? reasonRaw.trim() : undefined;
    const state = deps.registry.pause(bot.id, actor, reason);
    let abortedTurns = 0;
    try {
      abortedTurns = deps.abortBotTurns(bot.id);
    } catch {
      // Aborting is best-effort; the pause itself is already in force.
    }
    try {
      deps.audit?.('bot.paused', {
        actor,
        toolName: 'bot-pause',
        detail: { botId: bot.id, pausedAt: state.pausedAt, abortedTurns, ...(reason ? { reason } : {}) },
      });
    } catch {
      // Audit must never break pause.
    }
    res.json({ ok: true, ...state, abortedTurns });
  });

  r.post('/bots/:id/resume', (req: Request, res: Response) => {
    const bot = deps.getBot(req.params.id);
    if (!bot) {
      res.status(404).json({ error: `Unknown bot: "${req.params.id}"` });
      return;
    }
    const actor = actorOf(req);
    const was = deps.registry.state(bot.id);
    const state = deps.registry.resume(bot.id, actor);
    try {
      deps.audit?.('bot.resumed', {
        actor,
        toolName: 'bot-pause',
        detail: { botId: bot.id, wasPaused: was.paused, resumedAt: state.resumedAt },
      });
    } catch {
      // Audit must never break resume.
    }
    res.json({ ok: true, ...state });
  });

  router.use(r);
}
