// SPDX-License-Identifier: Apache-2.0
// Inbound webhook entry points: workflow triggers (createWebhookRouter) and
// bot-routine triggers (createRoutineWebhookRouter, workstream C).
//
// Workflow: POST /webhooks/:triggerId
//   - 404 when the trigger id is unknown, disabled, or not a webhook trigger
//   - 401 when the `x-webhook-secret` header does not match the stored secret
//     (compared with crypto.timingSafeEqual over SHA-256 digests)
//   - otherwise starts a workflow run and returns { runId }
//   (The workflow TriggerStore lives in @mvp/workflows. A-12 migrated its
//   storage to the same hash-at-rest scheme as A-1: only `sha256:<hex>`
//   is stored, plaintext is shown once at create/rotate, and verification
//   hashes the presentation and digest-compares timing-safe via the
//   store's verifySecret. Failed auth here is journalled and
//   failure-rate-limited via the same legacy guard discipline.)
//
// Routine: POST /webhooks/routines/:triggerId (separate mount)
//   - 404 unknown/disabled trigger or routine; 401 bad secret; 202
//     enqueues the routine's bot turn.
//   - A-1: trigger secrets are stored SHA-256-hashed at rest
//     (bot-routines.ts / legacy-webhook-secrets.ts; plaintext shown once
//     at create/rotate). Verification hashes the presented secret and
//     digest-compares against the stored hash, timing-safe. Failed auth
//     is journalled (IP + target + reason, writes throttled) and
//     failure-rate-limited per IP+target; successful auth is never
//     blocked by the limiter, so spraying bad secrets cannot lock out
//     the legitimate sender. Unknown / disabled trigger and disabled
//     routine all return the same 404 (the B5 convention) — the surface
//     never reveals which case it was, and a missing bot answers a
//     generic 500 rather than naming internals.
//
// Mount at boot, e.g. `app.use('/webhooks', createWebhookRouter({ runner, triggerStore }))`
// and `app.use('/webhooks/routines', createRoutineWebhookRouter({ routineStore, triggerStore, agentRuntime, getBots }))`.
// The TriggerStore/WorkflowRunner are constructed in the API boot sequence.

import { createHash, timingSafeEqual } from 'node:crypto';
import { evaluateWebhookPayloadFilter } from './webhook-payload-filter.js';
import { Router } from 'express';
import type { Request, Response } from 'express';
import type { WorkflowRunner } from '@mvp/workflows';
// Deep import: TriggerStore lives in @mvp/workflows' triggers module
// (not re-exported from the package index by design of this workstream).
import { TriggerStore } from '@mvp/workflows/dist/triggers.js';
import type { AgentRuntime, BotConfig } from '@mvp/agent-runtime';
import {
  RoutineStore,
  RoutineWebhookTriggerStore,
} from './bot-routines.js';
import {
  LegacyWebhookAuthGuard,
  legacySourceIp,
  verifyPresentedSecret,
} from './legacy-webhook-secrets.js';

export { TriggerStore };
export { RoutineStore, RoutineWebhookTriggerStore };

export interface WebhookRouterOptions {
  runner: WorkflowRunner;
  triggerStore: TriggerStore;
  /** Failed-auth journal + limiter (A-1); defaults per-router. */
  authGuard?: LegacyWebhookAuthGuard;
  authDataDir?: string;
}

function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Render a routine prompt template: `{{payload}}` (alias `{{body}}`) is
 * replaced with the webhook request body serialized as JSON.
 */
export function renderRoutinePrompt(template: string, body: unknown): string {
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return template.split('{{payload}}').join(payload).split('{{body}}').join(payload);
}

export interface RoutineWebhookRouterOptions {
  routineStore: RoutineStore;
  triggerStore: RoutineWebhookTriggerStore;
  agentRuntime: AgentRuntime;
  getBots: () => BotConfig[];
  /** Failed-auth journal + limiter (A-1); defaults per-router. */
  authGuard?: LegacyWebhookAuthGuard;
  authDataDir?: string;
  /** Override prompt rendering (default: {{payload}} substitution). */
  renderPrompt?: (template: string, body: unknown) => string;
  /**
   * Run executor (routine-runs.ts). When set, webhook-triggered turns
   * leave run records (trigger 'webhook'); when omitted, the legacy
   * fire-and-forget path is used.
   */
  runExecutor?: import('./routine-runs.js').RoutineRunExecutor;
}

/**
 * Inbound webhook entry points for bot-routine triggers (workstream C).
 *
 * POST /:triggerId
 *   - 404 when the trigger id is unknown, disabled, or its routine is
 *     unknown/disabled
 *   - 401 when the `x-webhook-secret` header does not match the trigger's
 *     stored secret HASH (A-1: the presentation is hashed and the digests
 *     compared timing-safe; the plaintext is never stored)
 *   - 202 otherwise: enqueues the routine's bot turn with the rendered
 *     prompt (fire-and-forget — the turn runs in the background)
 *
 * Mount at e.g. `app.use('/webhooks/routines', createRoutineWebhookRouter({...}))`.
 * The workflow webhook router is untouched; the two mounts do not collide
 * (`/:triggerId` there only matches single-segment paths).
 */
export function createRoutineWebhookRouter(opts: RoutineWebhookRouterOptions): Router {
  const router = Router();
  const render = opts.renderPrompt ?? renderRoutinePrompt;
  const authGuard = opts.authGuard ?? new LegacyWebhookAuthGuard({ dataDir: opts.authDataDir });

  router.post('/:triggerId', (req: Request, res: Response) => {
    const triggerId = req.params.triggerId;
    const sourceIp = legacySourceIp(req);
    const trigger = opts.triggerStore.get(triggerId);
    if (!trigger || !trigger.enabled || !trigger.secret) {
      authGuard.recordFailedAuth({ sourceIp, target: triggerId, reason: 'unknown_or_disabled_trigger' });
      res.status(404).json({ error: 'unknown routine webhook trigger' });
      return;
    }
    const provided = req.header('x-webhook-secret');
    // A-1: trigger.secret is the stored SHA-256 hash form; the
    // presentation is hashed and digest-compared timing-safe.
    if (!verifyPresentedSecret(provided, trigger.secret)) {
      const { rateLimited } = authGuard.recordFailedAuth({
        sourceIp,
        target: triggerId,
        reason: 'bad_secret',
      });
      if (rateLimited) {
        res.setHeader('Retry-After', '60');
        res.status(429).json({ error: 'too many failed authentication attempts' });
        return;
      }
      res.status(401).json({ error: 'invalid webhook secret' });
      return;
    }
    const routine = opts.routineStore.get(trigger.routineId);
    if (!routine || !routine.enabled) {
      res.status(404).json({ error: 'unknown routine webhook trigger' });
      return;
    }
    const bot = opts.getBots().find((b) => b.id === routine.botId);
    if (!bot) {
      // Generic on purpose (B5's 'routine cannot run'): naming the
      // missing bot would leak internal state to an external sender.
      res.status(500).json({ error: 'routine cannot run' });
      return;
    }
    // D1: payload field filter — evaluated only after authentication.
    // A non-matching delivery is acknowledged (202, same as a fired one,
    // so the sender learns nothing new) but starts no run.
    if (trigger.payloadFilter && !evaluateWebhookPayloadFilter(trigger.payloadFilter, req.body)) {
      res.status(202).json({ ok: true, filtered: true });
      return;
    }
    const sessionId = routine.sessionId ?? `routine_${routine.id}`;
    // Fire-and-forget: enqueue the turn and acknowledge immediately.
    // Webhook senders must not wait on a full agent turn.
    void (async () => {
      if (opts.runExecutor) {
        try {
          await opts.runExecutor.execute({
            routine,
            trigger: 'webhook',
            payload: req.body,
            sessionId,
          });
        } catch (err) {
          console.error(
            `[routine-webhook] run failed for routine "${routine.id}":`,
            err instanceof Error ? err.message : err,
          );
        }
        return;
      }
      const message = render(routine.promptTemplate, req.body);
      try {
        await opts.agentRuntime.runTurn({
          bot,
          message,
          sessionId,
          taskType: 'chat',
          // P1 #13: inbound webhooks are untrusted external content — the
          // turn is fenced and its approvals always go to the human.
          provenance: {
            origin: 'webhook',
            relayPath: [`webhook:${routine.id}`],
            relayNames: [`webhook ${routine.id}`],
            timestamp: new Date().toISOString(),
          },
          onEvent: () => {},
        });
      } catch (err) {
        console.error(
          `[routine-webhook] turn failed for routine "${routine.id}":`,
          err instanceof Error ? err.message : err,
        );
      }
    })();
    res.status(202).json({ ok: true, accepted: true, routineId: routine.id, triggerId: trigger.id });
    return;
  });

  return router;
}

// ---------------------------------------------------------------------------
// Script webhooks (#101): POST /script/:name fires a CONFIGURED script
// hook (kind 'script' from hooks-config.ts) with the request body as the
// hook payload — distinct from the routine/workflow webhook kinds above.
// The script's failure-stdout injection is returned to the caller.
// Mount: app.use('/webhooks', createScriptWebhookRouter({ hooks, secrets }))
// ---------------------------------------------------------------------------

export interface ScriptWebhookRouterOptions {
  /** Configured script-hook entries (from parseScriptHookConfig). */
  hooks: import('./hooks-config.js').ScriptHookEntry[] | (() => import('./hooks-config.js').ScriptHookEntry[]);
  /**
   * Optional per-hook shared secret, checked as `x-webhook-secret`
   * (timing-safe). A-1 storage note: these secrets are CONFIG-supplied
   * by the host (index.ts passes a record built from bot configuration;
   * today it passes an empty record, so no secret is enforced) — they
   * are NOT stored in any database, so there is no at-rest copy to
   * migrate and their storage is deliberately left alone. The surface
   * still gains the A-1 failed-auth journal + failure rate limit.
   */
  secrets?: Record<string, string>;
  /** Injectable runner for tests (defaults to runScriptHookOnce). */
  runHook?: (
    entry: import('./hooks-config.js').ScriptHookEntry,
    payload: unknown,
  ) => Promise<{ injections: string[]; errors: string[] }>;
  /** Failed-auth journal + limiter (A-1); defaults per-router. */
  authGuard?: LegacyWebhookAuthGuard;
  authDataDir?: string;
}

export function createScriptWebhookRouter(opts: ScriptWebhookRouterOptions): Router {
  const router = Router();
  const authGuard = opts.authGuard ?? new LegacyWebhookAuthGuard({ dataDir: opts.authDataDir });
  router.post('/script/:name', async (req: Request, res: Response) => {
    const { findScriptHook, runScriptHookOnce } = await import('./hooks-config.js');
    const entries = typeof opts.hooks === 'function' ? opts.hooks() : opts.hooks;
    const entry = findScriptHook(entries, req.params.name);
    if (!entry) {
      res.status(404).json({ error: `unknown script hook "${req.params.name}"` });
      return;
    }
    const secret = opts.secrets?.[req.params.name];
    if (secret && !secretsMatch(req.header('x-webhook-secret'), secret)) {
      const { rateLimited } = authGuard.recordFailedAuth({
        sourceIp: legacySourceIp(req),
        target: `script:${req.params.name}`,
        reason: 'bad_secret',
      });
      if (rateLimited) {
        res.setHeader('Retry-After', '60');
        res.status(429).json({ error: 'too many failed authentication attempts' });
        return;
      }
      res.status(401).json({ error: 'invalid webhook secret' });
      return;
    }
    try {
      const run = opts.runHook ?? ((e, p) => runScriptHookOnce(e, p));
      const result = await run(entry, { source: 'webhook', hook: req.params.name, body: req.body ?? {} });
      res.status(202).json({
        ok: true,
        hook: req.params.name,
        fired: true,
        injections: result.injections,
        ...(result.errors.length ? { errors: result.errors } : {}),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'script hook failed' });
    }
  });
  return router;
}

export function createWebhookRouter(opts: WebhookRouterOptions): Router {
  const router = Router();
  const authGuard = opts.authGuard ?? new LegacyWebhookAuthGuard({ dataDir: opts.authDataDir });

  router.post('/:triggerId', async (req: Request, res: Response) => {
    const triggerId = req.params.triggerId;
    const trigger = opts.triggerStore.get(triggerId);
    if (!trigger || !trigger.enabled || trigger.kind !== 'webhook' || !trigger.secret) {
      res.status(404).json({ error: 'unknown webhook trigger' });
      return;
    }
    const provided = req.header('x-webhook-secret');
    // A-12: trigger.secret is the stored SHA-256 hash form; the store
    // hashes the presentation and digest-compares timing-safe.
    if (!opts.triggerStore.verifySecret(triggerId, provided)) {
      const { rateLimited } = authGuard.recordFailedAuth({
        sourceIp: legacySourceIp(req),
        target: triggerId,
        reason: 'bad_secret',
      });
      if (rateLimited) {
        res.setHeader('Retry-After', '60');
        res.status(429).json({ error: 'too many failed authentication attempts' });
        return;
      }
      res.status(401).json({ error: 'invalid webhook secret' });
      return;
    }
    try {
      // Optional idempotency for senders that retry deliveries.
      const idempotencyKey = req.header('x-idempotency-key') || undefined;
      const run = await opts.runner.startRun(
        trigger.workflowId,
        {
          trigger: 'webhook',
          triggerId: trigger.id,
          receivedAt: new Date().toISOString(),
          body: req.body,
        },
        idempotencyKey ? { idempotencyKey } : undefined,
      );
      res.status(200).json({ runId: run.id });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'failed to start run' });
    }
    return;
  });

  return router;
}
