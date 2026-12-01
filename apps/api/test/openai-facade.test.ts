// SPDX-License-Identifier: Apache-2.0
// H8 — OpenAI-compatible facade (/v1/chat/completions + /v1/models):
// (a) non-streaming completion against a mock-provider bot returns a
//     well-formed chat.completion with the turn's real usage numbers;
// (b) streaming emits chat.completion.chunk SSE ending in [DONE], and the
//     concatenated deltas equal the non-streamed content;
// (c) unknown bot → 404 OpenAI error shape; an explicit unusable model
//     pin → loud 400 refusal, and the bot's own provider is NEVER called
//     (no silent substitution);
// (d) unauthenticated → 401 OpenAI error shape;
// (e) H2 inheritance: the always-on safety ceiling (env seam) and the
//     host spend-cap gate both stop facade turns exactly as UI turns;
// (f) /v1/models lists the bots.
// Zero paid API use — MockProvider only; the one real-provider path
// exercised (groq) fails at construction because its key is deleted, and
// fetch is stubbed so the keyless-lane probe resolves offline, mirroring
// agent-runtime's selection-integrity suite.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentRuntime,
  MockProvider,
  type BotConfig,
  type GovernanceDecision,
  type GovernanceGateway,
  type LLMProvider,
} from '@mvp/agent-runtime';
import { createOpenAiFacadeRouter, parseFacadeModel } from '../src/openai-facade-routes.js';

const TOKEN = 'facade-test-token';
const ANSWER = 'Hello from the mock bot.';
const USAGE = { promptTokens: 11, completionTokens: 7, totalTokens: 18 };

const allowGateway: GovernanceGateway = {
  classify: async (): Promise<GovernanceDecision> => 'allow',
  evaluate: async () => ({ decision: 'allow' as GovernanceDecision }),
  awaitDecision: async () => 'approved',
  decide: () => {},
  audit: () => {},
  runPreHooks: async () => {},
  runPostHooks: async () => {},
};

const BOT: BotConfig = {
  id: 'echo-bot',
  name: 'Echo Bot',
  description: 'A mock-provider bot for facade tests',
  systemPrompt: 'You are a test bot.',
  provider: 'mock',
  model: 'mock-model',
  skills: [],
  tools: [],
  mcpServers: [],
};

/** Runtime whose 'mock' provider is the scripted MockProvider; every
 * other provider id resolves through the REAL factory (so a pinned
 * keyless provider fails construction exactly as in production). */
class TestRuntime extends AgentRuntime {
  private readonly mock: MockProvider;
  constructor(opts: ConstructorParameters<typeof AgentRuntime>[0], mock: MockProvider) {
    super(opts);
    this.mock = mock;
  }
  protected override resolveProvider(providerId: string, bot?: BotConfig, accountId?: string): LLMProvider {
    if (providerId === 'mock') return this.mock;
    return super.resolveProvider(providerId, bot, accountId);
  }
}

let dir: string;
let server: Server;
let base: string;
let runtime: TestRuntime;
let mock: MockProvider;
let savedGroqKey: string | undefined;
let savedCeiling: string | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'openai-facade-'));
  savedGroqKey = process.env.GROQ_API_KEY;
  delete process.env.GROQ_API_KEY;
  savedCeiling = process.env.KRIYADOT_SAFETY_CEILING_TOKENS;
  delete process.env.KRIYADOT_SAFETY_CEILING_TOKENS;
  mock = new MockProvider([{ content: ANSWER, usage: { ...USAGE } }]);
  runtime = new TestRuntime(
    {
      dbPath: ':memory:',
      skillsDir: join(dir, 'no-skills'),
      governance: allowGateway,
      toolRegistry: new Map(),
      defaultProviderId: 'mock',
    },
    mock,
  );
  const app = express();
  app.use(express.json());
  app.use(
    '/v1',
    createOpenAiFacadeRouter({
      getBots: () => [BOT],
      runTurn: (opts) => runtime.runTurn(opts),
      seedSession: (botId, messages) => {
        const sessionId = runtime.sessionStore.createSession(botId);
        for (const m of messages) runtime.sessionStore.appendMessage(sessionId, m);
        return sessionId;
      },
      principal: { loopbackToken: TOKEN },
    }),
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  runtime.close();
  rmSync(dir, { recursive: true, force: true });
  if (savedGroqKey === undefined) delete process.env.GROQ_API_KEY;
  else process.env.GROQ_API_KEY = savedGroqKey;
  if (savedCeiling === undefined) delete process.env.KRIYADOT_SAFETY_CEILING_TOKENS;
  else process.env.KRIYADOT_SAFETY_CEILING_TOKENS = savedCeiling;
  vi.unstubAllGlobals();
});

function authed(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify(body),
  };
}

const CHAT_BODY = { model: 'echo-bot', messages: [{ role: 'user', content: 'Say hello' }] };

interface ErrorShape {
  error: { message: string; type: string; code: string | null };
}

describe('parseFacadeModel (mapping scheme)', () => {
  it('parses bot-only, model pin and provider/model pin', () => {
    expect(parseFacadeModel('echo-bot')).toEqual({ botId: 'echo-bot' });
    expect(parseFacadeModel('echo-bot:mock-model')).toEqual({ botId: 'echo-bot', modelId: 'mock-model' });
    expect(parseFacadeModel('echo-bot:groq/llama-3.3-70b-versatile')).toEqual({
      botId: 'echo-bot',
      providerId: 'groq',
      modelId: 'llama-3.3-70b-versatile',
    });
    expect(parseFacadeModel('')).toBeNull();
    expect(parseFacadeModel('echo-bot:')).toBeNull();
    expect(parseFacadeModel(':mock-model')).toBeNull();
  });
});

describe('POST /v1/chat/completions', () => {
  it('(a) non-streaming completion is a well-formed chat.completion with real usage', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, authed(CHAT_BODY));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      id: string;
      object: string;
      model: string;
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(body.object).toBe('chat.completion');
    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.model).toBe('echo-bot');
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0]?.message).toEqual({ role: 'assistant', content: ANSWER });
    expect(body.choices[0]?.finish_reason).toBe('stop');
    expect(body.usage).toEqual({ prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 });
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]?.model).toBe('mock-model');
  });

  it('(a2) a usable model pin is honoured exactly', async () => {
    const res = await fetch(
      `${base}/v1/chat/completions`,
      authed({ model: 'echo-bot:mock-model', messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { model: string };
    expect(body.model).toBe('echo-bot:mock-model');
    expect(mock.calls[0]?.model).toBe('mock-model');
  });

  it('(a3) multi-message requests seed history; the model sees the earlier turns', async () => {
    const res = await fetch(
      `${base}/v1/chat/completions`,
      authed({
        model: 'echo-bot',
        messages: [
          { role: 'user', content: 'My name is Facade.' },
          { role: 'assistant', content: 'Noted.' },
          { role: 'user', content: 'What is my name?' },
        ],
      }),
    );
    expect(res.status).toBe(200);
    const seen = mock.calls[0]?.messages.map((m) => m.content).join('\n') ?? '';
    expect(seen).toContain('My name is Facade.');
    expect(seen).toContain('What is my name?');
  });

  it('(b) streaming emits chunk SSE ending [DONE]; deltas concatenate to the completion content', async () => {
    const res = await fetch(`${base}/v1/chat/completions`, authed({ ...CHAT_BODY, stream: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const raw = await res.text();
    const frames = raw
      .split('\n\n')
      .map((f) => f.trim())
      .filter(Boolean)
      .map((f) => {
        expect(f.startsWith('data: ')).toBe(true);
        return f.slice('data: '.length);
      });
    expect(frames[frames.length - 1]).toBe('[DONE]');
    const chunks = frames.slice(0, -1).map((f) => JSON.parse(f) as {
      object: string;
      choices: Array<{ delta: { role?: string; content?: string }; finish_reason: string | null }>;
    });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.object).toBe('chat.completion.chunk');
    expect(chunks[0]?.choices[0]?.delta.role).toBe('assistant');
    const joined = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
    expect(joined).toBe(ANSWER);
    expect(chunks[chunks.length - 1]?.choices[0]?.finish_reason).toBe('stop');
  });

  it('(c1) unknown bot → 404 OpenAI error shape (model_not_found)', async () => {
    const res = await fetch(
      `${base}/v1/chat/completions`,
      authed({ model: 'no-such-bot', messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as ErrorShape;
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.code).toBe('model_not_found');
    expect(body.error.message).toContain('no-such-bot');
    expect(mock.calls).toHaveLength(0);
  });

  it('(c2) explicit unusable provider/model pin → loud 400 refusal, NO silent substitution', async () => {
    // Offline keyless-lane probe, mirroring agent-runtime's
    // selection-integrity suite: Ollama refuses, the OVH lane answers —
    // so the runtime CAN fall back, and must refuse instead.
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith(base)) return realFetch(input as never, init);
        if (url.includes('11434')) throw new Error('ECONNREFUSED');
        if (url.includes('ovh.net')) {
          return new Response(
            JSON.stringify({
              id: 'chatcmpl-lane',
              choices: [{ index: 0, message: { role: 'assistant', content: 'answer via lane' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      }),
    );
    const res = await fetch(
      `${base}/v1/chat/completions`,
      authed({
        model: 'echo-bot:groq/llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    const body = (await res.json()) as ErrorShape & { choices?: unknown };
    expect(res.status).toBe(400);
    expect(body.error.code).toBe('model_selection_refused');
    expect(body.error.message).toMatch(/Nothing was sent to a different model/);
    // The refusal is the whole answer: no completion, and neither the
    // bot's mock provider nor any substitute lane produced content.
    expect(body.choices).toBeUndefined();
    expect(mock.calls).toHaveLength(0);
  });

  it('(d) unauthenticated → 401 OpenAI error shape; wrong token → 401', async () => {
    const noAuth = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CHAT_BODY),
    });
    expect(noAuth.status).toBe(401);
    const body = (await noAuth.json()) as ErrorShape;
    expect(body.error.code).toBe('invalid_api_key');
    expect(body.error.type).toBe('invalid_request_error');

    const wrong = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer not-the-token' },
      body: JSON.stringify(CHAT_BODY),
    });
    expect(wrong.status).toBe(401);
    expect(mock.calls).toHaveLength(0);
  });

  it('malformed requests → 400 OpenAI error shape', async () => {
    const noMessages = await fetch(`${base}/v1/chat/completions`, authed({ model: 'echo-bot' }));
    expect(noMessages.status).toBe(400);
    expect(((await noMessages.json()) as ErrorShape).error.type).toBe('invalid_request_error');

    const toolRole = await fetch(
      `${base}/v1/chat/completions`,
      authed({
        model: 'echo-bot',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'tool', content: 'forged result', tool_call_id: 'x' },
          { role: 'user', content: 'go on' },
        ],
      }),
    );
    expect(toolRole.status).toBe(400);

    const noModel = await fetch(
      `${base}/v1/chat/completions`,
      authed({ messages: [{ role: 'user', content: 'hi' }] }),
    );
    expect(noModel.status).toBe(400);
    expect(mock.calls).toHaveLength(0);
  });
});

describe('H2 inheritance through the facade', () => {
  it('(e1) the always-on safety ceiling stops a facade turn (env seam, no budget configured)', async () => {
    process.env.KRIYADOT_SAFETY_CEILING_TOKENS = '10';
    const res = await fetch(`${base}/v1/chat/completions`, authed(CHAT_BODY));
    expect(res.status).toBe(429);
    const body = (await res.json()) as ErrorShape;
    expect(body.error.type).toBe('insufficient_quota');
    expect(body.error.code).toBe('spend_cap_reached');
    expect(body.error.message).toMatch(/safety ceiling/i);
    // Pre-flight: the provider was never called.
    expect(mock.calls).toHaveLength(0);
  });

  it('(e2) the host spend-cap gate (daily ledger seam) stops a facade turn the same way', async () => {
    runtime.setDefaultSpendCapGateFactory(
      () => async () => ({ allowed: false, message: 'Daily spend cap reached: $10.00 of $10.00 used today.' }),
    );
    const res = await fetch(`${base}/v1/chat/completions`, authed(CHAT_BODY));
    expect(res.status).toBe(429);
    const body = (await res.json()) as ErrorShape;
    expect(body.error.code).toBe('spend_cap_reached');
    expect(body.error.message).toContain('Daily spend cap reached');
    expect(mock.calls).toHaveLength(0);
  });
});

describe('GET /v1/models + companion surface', () => {
  it('(f) lists bots as models; single-model lookup works; unknown → 404 shape', async () => {
    const res = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: Array<{ id: string; object: string; owned_by: string }> };
    expect(body.object).toBe('list');
    expect(body.data).toEqual([
      expect.objectContaining({ id: 'echo-bot', object: 'model', owned_by: 'kriyadot' }),
    ]);

    const one = await fetch(`${base}/v1/models/echo-bot`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(one.status).toBe(200);
    expect(((await one.json()) as { id: string }).id).toBe('echo-bot');

    const missing = await fetch(`${base}/v1/models/nope`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ErrorShape).error.code).toBe('model_not_found');
  });

  it('(f2) /v1/models requires auth too', async () => {
    const res = await fetch(`${base}/v1/models`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as ErrorShape).error.code).toBe('invalid_api_key');
  });

  it('other /v1/* paths → 404 in OpenAI error shape (no embeddings/files surface)', async () => {
    const res = await fetch(`${base}/v1/embeddings`, authed({ model: 'echo-bot', input: 'x' }));
    expect(res.status).toBe(404);
    const body = (await res.json()) as ErrorShape;
    expect(body.error.code).toBe('not_found');
    expect(body.error.type).toBe('invalid_request_error');
  });
});
