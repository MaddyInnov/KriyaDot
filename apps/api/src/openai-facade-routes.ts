// SPDX-License-Identifier: Apache-2.0
// H8 — OpenAI-compatible server facade (Hachi parity programme, wave 3).
//
//   POST /v1/chat/completions   — run ONE KriyaDot bot turn, OpenAI wire shape
//   GET  /v1/models             — list bots as discoverable "models"
//   GET  /v1/models/:id         — one bot as a model object
//   *    /v1/*                  — 404 in OpenAI error shape (no other surface)
//
// Design adapted from OpenGigantic/hachi (Apache-2.0), which ships the same
// facade idea in its FastAPI gateway; re-implemented here in TypeScript
// against KriyaDot's runtime — original code only, no Hachi Python copied,
// and (per standing orders) no web-session scraping anywhere near it. The
// OpenAI wire shapes themselves (chat.completion, chat.completion.chunk,
// {error:{message,type,code}}) are the public API conventions every
// OpenAI client library speaks; they are implemented from those conventions.
//
// WHY THIS EXISTS: any tool that can be pointed at an OpenAI base URL —
// scripts, other agents, IDE plugins, `openai` SDKs — can now drive a
// KriyaDot bot as if it were a model endpoint, WITHOUT a second, weaker
// execution path. Every facade turn goes through agentRuntime.runTurn,
// the exact path the web UI's /api/chat uses, so governance, approval
// posture, the host spend-cap gate (billing daily/monthly ledger) and the
// H2 always-on safety ceiling + per-session caps all apply unchanged.
// There is deliberately NO facade-specific bypass of any of them.
//
// MODEL-FIELD MAPPING (the core contract — documented for client authors):
//   The OpenAI `model` field selects the KriyaDot BOT (the endpoint
//   personality), not a raw provider model:
//     "model": "<botId>"                          → the bot, on its own
//                                                   configured provider+model.
//     "model": "<botId>:<modelId>"                → the bot, with the
//                                                   underlying model pinned
//                                                   to <modelId> on the bot's
//                                                   own provider.
//     "model": "<botId>:<providerId>/<modelId>"   → the bot, with BOTH the
//                                                   provider and model pinned.
//   A pin is an EXPLICIT selection under the standing selection-integrity
//   rule: it is honoured or refused loudly (HTTP 400, code
//   "model_selection_refused") — never silently substituted with another
//   lane or model. With no pin, the bot's own defaults/routing apply,
//   exactly as a UI turn with no picker choice. The response `model`
//   echoes the requested model string verbatim (OpenAI convention).
//   GET /v1/models lists the canonical "<botId>" values.
//
// REQUEST FIELDS:
//   Honoured: model, messages, stream, response_format ({type:
//   "json_object"} / {type:"json_schema", name?, schema, strict?} — same
//   semantics as the chat route's structured-output option).
//   Accepted and IGNORED (documented, not silently pretended): temperature,
//   top_p, presence_penalty, frequency_penalty, max_tokens,
//   max_completion_tokens, stop, n, seed, user, tools, tool_choice —
//   KriyaDot turns have no per-turn sampling knobs; the bot's own toolset
//   is server-side and always governed, so client-supplied tool schemas
//   are meaningless here. Unknown top-level fields are ignored, matching
//   OpenAI's own forward-compatibility posture.
//   Messages: roles system/user/assistant are supported. Content may be a
//   string or an array of parts; only {type:"text"} parts are read (other
//   part kinds are ignored — media rides the UI's own upload path, not
//   this facade). `tool`-role messages are REJECTED (400): tool execution
//   happens inside the governed turn, a client cannot inject tool results.
//
// CONVERSATION STATE: KriyaDot sessions are server-side. Mapping:
//   - Body extension `session_id` (string, non-standard, documented) or
//     header `X-KriyaDot-Session-Id`: the turn joins that server session;
//     only the last user message is sent (history already lives there).
//   - Otherwise, when the request carries earlier messages, they are
//     seeded verbatim into a fresh server session and the last user
//     message runs as the turn — the stateless-client convention.
//   - A single-message request with no session id runs in a fresh
//     ephemeral session.
//
// AUTH: the SAME credentials as the rest of the API — resolvePrincipal()
// (principal.ts): tenancy JWT, SSO session token, or the loopback owner
// token (the programmatic API credential local clients use), presented as
// `Authorization: Bearer <token>`. NOTE: /v1 lives outside /api, so the
// global loopback middleware's path scope does not cover it — this router
// therefore enforces principal auth ITSELF on every route, before any
// handler runs. Unauthenticated → 401 in OpenAI error shape. No new
// unauthenticated surface is introduced.
//
// GOVERNANCE / APPROVALS: a facade turn runs under the bot's existing
// policy, identical to a group-room or delegate turn (the other
// non-UI runTurn surfaces). Tool calls that require approval raise the
// same approval cards as elsewhere and the turn waits on the runtime's
// normal decision path (approval timeout applies); nothing is
// auto-approved and nothing bypasses governance. A turn whose tool calls
// are denied simply completes with whatever the model says about the
// denial, as on every other surface.
//
// ERROR MAPPING (all bodies are {error:{message,type,code}}):
//   401  unauthenticated                    invalid_request_error / invalid_api_key
//   400  malformed request                  invalid_request_error / (field-specific code or null)
//   400  selection-integrity refusal        invalid_request_error / model_selection_refused
//   404  unknown bot (model field)          invalid_request_error / model_not_found
//   404  any other /v1/* path               invalid_request_error / not_found
//   429  spend gate / safety ceiling /      insufficient_quota   / spend_cap_reached
//        session cap / turn budget stop
//   502  turn failed (provider/runtime)     api_error             / turn_failed
//   500  unexpected facade failure          api_error             / internal_error
// Spend stops are HTTP errors (not fake completions): a standard client
// surfaces 429 + insufficient_quota sanely, whereas a "successful"
// completion carrying an error string would be mistaken for model output.
// For STREAMING requests the SSE headers are held until the first token,
// so a pre-flight stop (selection refusal, spend gate, ceiling) still
// returns the JSON error above; a stop AFTER tokens flowed is sent as an
// SSE `data: {"error": …}` frame followed by [DONE], the shape OpenAI
// itself uses for mid-stream failures.
//
// STREAMING: token events from the turn become chat.completion.chunk
// deltas verbatim, in order. A runtime `retract` event (mid-stream
// provider swap) cannot unsend SSE bytes — already-sent deltas stand,
// exactly as on the UI's own SSE stream; the non-streamed response text
// applies retractions. `stream_options.include_usage: true` adds a
// final usage chunk before [DONE], per OpenAI convention.
//
// HOST WIRING (index.ts):
//   app.use('/v1', createOpenAiFacadeRouter({
//     getBots: () => seed.bots,
//     runTurn: (opts) => agentRuntime.runTurn(opts),
//     seedSession: (botId, messages) => { …sessionStore… },
//     principal: { dataDir: config.dataDir, loopbackToken },
//   }));

import { randomUUID } from 'node:crypto';
import express, { type Router } from 'express';
import {
  ProviderSelectionRefusedError,
  type BotConfig,
  type ChatMessage,
  type RunTurnOptions,
  type StreamEvent,
  type StructuredOutputSpec,
  type TokenUsage,
} from '@mvp/agent-runtime';
import { resolvePrincipal, type PrincipalContext } from './principal.js';

export interface OpenAiFacadeDeps {
  /** Live bot roster — the facade's "models". */
  getBots: () => BotConfig[];
  /**
   * The normal turn path (host wires agentRuntime.runTurn). Governance,
   * approvals, the spend-cap gate and the H2 ceiling live inside it —
   * the facade adds nothing and removes nothing.
   */
  runTurn: (opts: RunTurnOptions) => Promise<TokenUsage>;
  /**
   * Seed a fresh server session with prior conversation messages and
   * return its id (host wires the runtime session store). Optional: when
   * absent, multi-message requests run only their last user message.
   */
  seedSession?: (botId: string, messages: ChatMessage[]) => string;
  /** Principal resolution context (same wiring as tenancy-scoped routers). */
  principal: PrincipalContext;
}

/** Same bound as the chat route's message validation (routes.ts). */
const MAX_MESSAGE_CHARS = 200_000;

interface OpenAiErrorBody {
  error: { message: string; type: string; code: string | null; param: string | null };
}

function errorBody(message: string, type: string, code: string | null, param: string | null = null): OpenAiErrorBody {
  return { error: { message, type, code, param } };
}

function sendError(
  res: express.Response,
  status: number,
  message: string,
  type: string,
  code: string | null,
  param: string | null = null,
): void {
  res.status(status).json(errorBody(message, type, code, param));
}

/** Parsed model field: the bot plus an optional explicit pin. */
export interface ParsedFacadeModel {
  botId: string;
  /** Explicit provider pin (from "<providerId>/<modelId>"), when given. */
  providerId?: string;
  /** Explicit model pin, when given. */
  modelId?: string;
}

/**
 * Parse the OpenAI `model` field per the mapping in the module header.
 * The bot id charset excludes ':' and '/', so the first ':' separates
 * the bot from the pin and a '/' inside the pin separates provider from
 * model. Returns null when the shape cannot be a mapping at all.
 */
export function parseFacadeModel(raw: string): ParsedFacadeModel | null {
  const value = raw.trim();
  if (!value) return null;
  const colon = value.indexOf(':');
  if (colon === -1) return { botId: value };
  const botId = value.slice(0, colon).trim();
  const pin = value.slice(colon + 1).trim();
  if (!botId || !pin) return null;
  const slash = pin.indexOf('/');
  if (slash === -1) return { botId, modelId: pin };
  const providerId = pin.slice(0, slash).trim();
  const modelId = pin.slice(slash + 1).trim();
  if (!providerId || !modelId) return null;
  return { botId, providerId, modelId };
}

/** One entry of the request's messages array, after validation. */
interface FacadeMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Extract text from an OpenAI message content (string or text parts). */
function contentText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') parts.push(text);
      }
      // Non-text parts are ignored (documented in the module header).
    }
    return parts.join('');
  }
  return null;
}

/**
 * Validate the messages array. Returns { messages } or { error } with a
 * client-actionable message. The last message must be a user message —
 * a completion request answers the user's latest turn.
 */
function validateMessages(raw: unknown): { messages: FacadeMessage[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: 'messages must be a non-empty array of {role, content} objects' };
  }
  const messages: FacadeMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return { error: 'each message must be an object with role and content' };
    const role = (entry as { role?: unknown }).role;
    if (role === 'tool' || role === 'function') {
      return {
        error:
          'tool-role messages are not accepted: tool execution happens inside the governed KriyaDot turn, so a client cannot inject tool results',
      };
    }
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      return { error: `unsupported message role "${String(role)}" (expected system, user or assistant)` };
    }
    const content = contentText((entry as { content?: unknown }).content);
    if (content === null) return { error: 'message content must be a string or an array of text parts' };
    messages.push({ role, content });
  }
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return { error: 'the last message must have role "user"' };
  if (!last.content.trim()) return { error: 'the last user message must not be empty' };
  if (last.content.length > MAX_MESSAGE_CHARS) {
    return { error: `the last user message exceeds ${MAX_MESSAGE_CHARS} characters` };
  }
  return { messages };
}

/** response_format → runtime StructuredOutputSpec (chat-route semantics). */
function parseResponseFormat(raw: unknown): StructuredOutputSpec | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.type === 'json_object') return { type: 'json_object' };
  if (r.type === 'json_schema') {
    // OpenAI nests the schema under `json_schema: {name, schema, strict}`.
    const inner = (typeof r.json_schema === 'object' && r.json_schema !== null
      ? (r.json_schema as Record<string, unknown>)
      : r) as Record<string, unknown>;
    if (typeof inner.schema === 'object' && inner.schema !== null) {
      return {
        type: 'json_schema',
        name: typeof inner.name === 'string' && inner.name ? inner.name : undefined,
        schema: inner.schema as Record<string, unknown>,
        strict: typeof inner.strict === 'boolean' ? inner.strict : undefined,
      };
    }
  }
  return undefined;
}

function modelObject(bot: BotConfig): Record<string, unknown> {
  return {
    id: bot.id,
    object: 'model',
    // Bots are local configuration, not timestamped records — 0 is the
    // honest value (documented in the module header's companion record).
    created: 0,
    owned_by: 'kriyadot',
    name: bot.name,
    description: bot.description,
  };
}

export function createOpenAiFacadeRouter(deps: OpenAiFacadeDeps): Router {
  const router = express.Router();

  // Auth first, on EVERY facade route (see header: /v1 is outside the
  // /api loopback middleware's path scope, so the router gates itself
  // with the same principal resolution the rest of the API uses).
  router.use((req, res, next) => {
    const principal = resolvePrincipal(req, deps.principal);
    if (!principal) {
      sendError(
        res,
        401,
        'Invalid authentication credentials: present the API credential as an Authorization: Bearer <token> header',
        'invalid_request_error',
        'invalid_api_key',
      );
      return;
    }
    next();
  });

  router.get('/models', (_req, res) => {
    res.json({ object: 'list', data: deps.getBots().map(modelObject) });
  });

  router.get('/models/:id', (req, res) => {
    const bot = deps.getBots().find((b) => b.id === req.params.id);
    if (!bot) {
      sendError(res, 404, `The model '${req.params.id}' does not exist`, 'invalid_request_error', 'model_not_found', 'model');
      return;
    }
    res.json(modelObject(bot));
  });

  router.post('/chat/completions', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;

    // ---- Request validation (400s, OpenAI error shape) ----------------
    if (typeof body.model !== 'string' || !body.model.trim()) {
      sendError(res, 400, 'model is required: name a KriyaDot bot id (see GET /v1/models)', 'invalid_request_error', null, 'model');
      return;
    }
    const parsed = parseFacadeModel(body.model);
    if (!parsed) {
      sendError(
        res,
        400,
        `model "${body.model}" is not a valid bot reference (expected "<botId>", "<botId>:<modelId>" or "<botId>:<providerId>/<modelId>")`,
        'invalid_request_error',
        null,
        'model',
      );
      return;
    }
    const bot = deps.getBots().find((b) => b.id === parsed.botId);
    if (!bot) {
      sendError(
        res,
        404,
        `The model '${body.model}' does not exist: no KriyaDot bot with id "${parsed.botId}" (see GET /v1/models)`,
        'invalid_request_error',
        'model_not_found',
        'model',
      );
      return;
    }
    const validated = validateMessages(body.messages);
    if ('error' in validated) {
      sendError(res, 400, validated.error, 'invalid_request_error', null, 'messages');
      return;
    }
    const messages = validated.messages;
    const lastUser = messages[messages.length - 1] as FacadeMessage;
    const stream = body.stream === true;
    const includeUsage =
      stream &&
      typeof body.stream_options === 'object' &&
      body.stream_options !== null &&
      (body.stream_options as { include_usage?: unknown }).include_usage === true;
    const responseFormat = parseResponseFormat(body.response_format);

    // ---- Session mapping (see header) ---------------------------------
    const headerSession = req.header('x-kriyadot-session-id');
    const explicitSession =
      typeof body.session_id === 'string' && body.session_id
        ? body.session_id
        : typeof headerSession === 'string' && headerSession
          ? headerSession
          : undefined;
    let sessionId = explicitSession;
    if (!sessionId && messages.length > 1 && deps.seedSession) {
      try {
        sessionId = deps.seedSession(
          bot.id,
          messages.slice(0, -1).map((m) => ({ role: m.role, content: m.content })),
        );
      } catch {
        sessionId = undefined; // seeding must never break the turn; it degrades to last-message-only
      }
    }

    // ---- Turn execution through the normal runtime path ---------------
    const completionId = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const requestedModel = body.model;

    let text = '';
    let spendStop: { message: string; capKind: string } | null = null;
    let turnError: string | null = null;
    let streamedAny = false;

    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null): void => {
      if (!streamedAny) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        streamedAny = true;
      }
      const chunk = {
        id: completionId,
        object: 'chat.completion.chunk',
        created,
        model: requestedModel,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    };

    const onEvent = (event: StreamEvent): void => {
      if (event.type === 'token') {
        text += event.content;
        if (stream) {
          // First delta carries the assistant role, per OpenAI convention.
          writeChunk(
            streamedAny ? { content: event.content } : { role: 'assistant', content: event.content },
            null,
          );
        }
      } else if (event.type === 'retract') {
        // Non-streamed text applies the retraction; already-sent SSE
        // deltas cannot be unsent (documented in the header).
        const n = Math.min(Math.max(0, event.retractedChars), text.length);
        if (n > 0) text = text.slice(0, text.length - n);
      } else if (event.type === 'spend_cap_reached') {
        spendStop = { message: event.message, capKind: event.capKind };
      } else if (event.type === 'error') {
        if (!spendStop) turnError = event.message;
      }
      // tool_call / approval / notice / step events are internal turn
      // mechanics: governance handles them exactly as on other surfaces;
      // the OpenAI wire format has no frame for them, so they are not
      // forwarded (the final message reflects their outcomes).
    };

    let usage: TokenUsage;
    try {
      usage = await deps.runTurn({
        bot,
        message: lastUser.content,
        sessionId,
        // Explicit pin → selection integrity: honoured or refused loudly
        // by the runtime, never silently substituted.
        ...(parsed.providerId || parsed.modelId
          ? {
              explicitSelection: true as const,
              selectedProviderId: parsed.providerId,
              selectedModel: parsed.modelId,
              providerId: parsed.providerId,
              model: parsed.modelId,
            }
          : {}),
        ...(responseFormat ? { responseFormat } : {}),
        taskType: 'chat',
        onEvent,
      });
    } catch (err) {
      if (streamedAny) {
        // Mid-stream failure: an error frame + [DONE] is the shape a
        // standard client already handles (see header).
        const message = err instanceof Error ? err.message : String(err);
        res.write(`data: ${JSON.stringify(errorBody(message, 'api_error', 'turn_failed'))}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (err instanceof ProviderSelectionRefusedError) {
        sendError(res, 400, err.message, 'invalid_request_error', 'model_selection_refused', 'model');
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      // A provider config error (e.g. the pinned provider has no key) is
      // a loud refusal of the explicit selection, not a server fault —
      // surface it with the selection code so clients can act on it.
      if ((parsed.providerId || parsed.modelId) && /Missing [A-Z0-9_]+:|not configured|Unknown provider/i.test(message)) {
        sendError(res, 400, message, 'invalid_request_error', 'model_selection_refused', 'model');
        return;
      }
      sendError(res, 502, message, 'api_error', 'turn_failed');
      return;
    }

    // Spend stops return from runTurn (they do not throw): the gate /
    // ceiling stopped the turn before or between provider calls.
    if (spendStop) {
      const stop = spendStop as { message: string; capKind: string };
      if (streamedAny) {
        res.write(
          `data: ${JSON.stringify(errorBody(stop.message, 'insufficient_quota', 'spend_cap_reached'))}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      sendError(res, 429, stop.message, 'insufficient_quota', 'spend_cap_reached');
      return;
    }
    if (turnError && !text) {
      if (streamedAny) {
        res.write(`data: ${JSON.stringify(errorBody(turnError, 'api_error', 'turn_failed'))}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      sendError(res, 502, turnError, 'api_error', 'turn_failed');
      return;
    }

    const usageBody = {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
    };

    if (stream) {
      writeChunk({}, 'stop');
      if (includeUsage) {
        if (!streamedAny) {
          // A turn that produced no tokens still opens the stream here.
          res.status(200);
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');
          streamedAny = true;
        }
        res.write(
          `data: ${JSON.stringify({
            id: completionId,
            object: 'chat.completion.chunk',
            created,
            model: requestedModel,
            choices: [],
            usage: usageBody,
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.json({
      id: completionId,
      object: 'chat.completion',
      created,
      model: requestedModel,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop',
        },
      ],
      usage: usageBody,
    });
  });

  // Every other /v1/* path: a clean 404 in OpenAI error shape (no
  // embeddings/files/etc. surface exists — see the task scope).
  router.use((req, res) => {
    sendError(
      res,
      404,
      `Unknown endpoint ${req.method} /v1${req.path}: this facade serves only POST /v1/chat/completions and GET /v1/models`,
      'invalid_request_error',
      'not_found',
    );
  });

  return router;
}
