// SPDX-License-Identifier: Apache-2.0
// H2 — always-on safety ceiling + per-session caps (Hachi parity):
// - the token ceiling trips PRE-FLIGHT with NO budget/caps configured
//   anywhere (the default install is protected — that is the point)
// - a normal multi-call session under the default ceiling never trips
// - a per-session cap trips independently of any per-turn budget,
//   accumulating across turns of the same session
// - the post-call backstop stops a turn whose provider-reported usage
//   overshoots the projection
// - refusal messages name the ceiling and the raise path
// - the explicit opt-in maxBudgetUsd behaviour is unchanged
// Zero paid API usage — MockProvider only.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentRuntime } from '../src/runtime.js';
import {
  DEFAULT_SAFETY_CEILING_TOKENS,
  checkCeiling,
  deriveDelegateSessionCap,
  resolveSafetyCeilingTokens,
  resolveSessionTokenCap,
} from '../src/safety-ceiling.js';
import { MockProvider } from '../src/providers/mock.js';
import type { MockStep } from '../src/providers/mock.js';
import type { GovernanceDecision, GovernanceGateway } from '../src/governance.js';
import type { BotConfig, StreamEvent, TokenUsage } from '../src/types.js';

let dir: string;
const ENV_KEY = 'KRIYADOT_SAFETY_CEILING_TOKENS';
let savedEnv: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mvp-safety-ceiling-'));
  savedEnv = process.env[ENV_KEY];
  delete process.env[ENV_KEY];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
});

class FakeGateway implements GovernanceGateway {
  readonly audits: Array<{ action: string; detail: unknown }> = [];
  async classify(): Promise<GovernanceDecision> {
    return 'allow';
  }
  async evaluate(): Promise<{ decision: GovernanceDecision }> {
    return { decision: 'allow' };
  }
  async awaitDecision(): Promise<'approved' | 'denied'> {
    return 'approved';
  }
  decide(): void {}
  audit(entry: { type: string; detail?: unknown }): void {
    this.audits.push({ action: entry.type, detail: entry.detail });
  }
  async runPreHooks(): Promise<void> {}
  async runPostHooks(): Promise<void> {}
}

function testBot(model = 'mock-model'): BotConfig {
  return {
    id: 'bot-test',
    name: 'Test Bot',
    description: 'A bot for tests',
    systemPrompt: 'You are a test bot.',
    provider: 'mock',
    model,
    skills: [],
    tools: [],
    mcpServers: [],
  };
}

function makeRuntime(provider: MockProvider, gateway: FakeGateway, defaultProviderId = 'mock'): AgentRuntime {
  class TestRuntime extends AgentRuntime {
    protected resolveProvider(): MockProvider {
      return provider;
    }
  }
  return new TestRuntime({
    dbPath: ':memory:',
    skillsDir: '/tmp/agent-runtime-test-skills-missing',
    governance: gateway,
    toolRegistry: new Map(),
    defaultProviderId,
  });
}

interface RunOpts {
  sessionId?: string;
  safetyCeilingTokens?: number;
  sessionTokenCap?: number;
  maxBudgetUsd?: number;
}

async function run(
  runtime: AgentRuntime,
  bot: BotConfig,
  opts: RunOpts = {},
): Promise<{ events: StreamEvent[]; usage: TokenUsage }> {
  const events: StreamEvent[] = [];
  const usage = await runtime.runTurn({
    bot,
    message: 'hello',
    sessionId: opts.sessionId ?? 's-ceiling',
    safetyCeilingTokens: opts.safetyCeilingTokens,
    sessionTokenCap: opts.sessionTokenCap,
    maxBudgetUsd: opts.maxBudgetUsd,
    onEvent: (e) => {
      events.push(e);
    },
  });
  return { events, usage };
}

const usageStep = (totalTokens: number): MockStep => ({
  content: 'ok',
  usage: { promptTokens: totalTokens - 5, completionTokens: 5, totalTokens },
});

describe('resolveSafetyCeilingTokens / resolveSessionTokenCap (pure)', () => {
  it('defaults to the documented ceiling with nothing configured', () => {
    expect(resolveSafetyCeilingTokens({ env: {} })).toBe(DEFAULT_SAFETY_CEILING_TOKENS);
    expect(DEFAULT_SAFETY_CEILING_TOKENS).toBe(10_000_000);
  });

  it('env overrides; invalid env falls back to the default (never silently unprotected)', () => {
    expect(resolveSafetyCeilingTokens({ env: { [ENV_KEY]: '12345' } })).toBe(12345);
    expect(resolveSafetyCeilingTokens({ env: { [ENV_KEY]: 'abc' } })).toBe(DEFAULT_SAFETY_CEILING_TOKENS);
    expect(resolveSafetyCeilingTokens({ env: { [ENV_KEY]: '-5' } })).toBe(DEFAULT_SAFETY_CEILING_TOKENS);
    expect(resolveSafetyCeilingTokens({ env: { [ENV_KEY]: '1.5' } })).toBe(DEFAULT_SAFETY_CEILING_TOKENS);
  });

  it('0 disables only when deliberate (option or env); option wins over env', () => {
    expect(resolveSafetyCeilingTokens({ env: { [ENV_KEY]: '0' } })).toBe(0);
    expect(resolveSafetyCeilingTokens({ option: 0, env: { [ENV_KEY]: '500' } })).toBe(0);
    expect(resolveSafetyCeilingTokens({ option: 777, env: { [ENV_KEY]: '500' } })).toBe(777);
  });

  it('session cap defaults to the ceiling; explicit cap wins; explicit 0 = no separate cap', () => {
    expect(resolveSessionTokenCap({ ceilingTokens: 1000 })).toBe(1000);
    expect(resolveSessionTokenCap({ sessionCap: 250, ceilingTokens: 1000 })).toBe(250);
    expect(resolveSessionTokenCap({ sessionCap: 0, ceilingTokens: 1000 })).toBe(0);
  });

  it('checkCeiling projects prior + turn + next call and names the tighter limit', () => {
    const base = { sessionPriorTokens: 100, turnTokens: 50, projectedNextCallTokens: 4096 };
    expect(checkCeiling({ ...base, ceilingTokens: 10_000, sessionCapTokens: 10_000 }).allowed).toBe(true);
    const ceil = checkCeiling({ ...base, ceilingTokens: 4000, sessionCapTokens: 4000 });
    expect(ceil).toMatchObject({ allowed: false, capKind: 'safety-ceiling', effectiveLimit: 4000 });
    const sess = checkCeiling({ ...base, ceilingTokens: 10_000, sessionCapTokens: 4000 });
    expect(sess).toMatchObject({ allowed: false, capKind: 'session-cap', effectiveLimit: 4000 });
  });

  it('deriveDelegateSessionCap gives the parent the remaining headroom only', () => {
    expect(deriveDelegateSessionCap({ parentSessionTokens: 3000, parentEffectiveLimit: 10_000 })).toBe(7000);
    expect(deriveDelegateSessionCap({ parentSessionTokens: 10_000, parentEffectiveLimit: 10_000 })).toBe(0);
    expect(deriveDelegateSessionCap({ parentSessionTokens: 99_000, parentEffectiveLimit: 10_000 })).toBe(0);
  });
});

describe('always-on ceiling in the loop (no budget configured anywhere)', () => {
  it('(a) trips pre-flight with NO maxBudgetUsd and NO spend-cap gate', async () => {
    const provider = new MockProvider([{ content: 'should never run' }]);
    const gateway = new FakeGateway();
    const runtime = makeRuntime(provider, gateway);
    const { events } = await run(runtime, testBot(), { safetyCeilingTokens: 1000 });
    expect(provider.calls).toHaveLength(0);
    const cap = events.find((e) => e.type === 'spend_cap_reached');
    expect(cap).toMatchObject({ capKind: 'safety-ceiling' });
    expect((cap as { message: string }).message).toContain('Safety ceiling reached');
    expect(events.some((e) => e.type === 'error')).toBe(true);
    expect(gateway.audits.some((a) => a.action === 'turn.safety_ceiling')).toBe(true);
  });

  it('(a2) trips from the env var alone (no per-turn option)', async () => {
    process.env[ENV_KEY] = '1000';
    const provider = new MockProvider([{ content: 'should never run' }]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const { events } = await run(runtime, testBot(), {});
    expect(provider.calls).toHaveLength(0);
    expect(events.find((e) => e.type === 'spend_cap_reached')).toMatchObject({ capKind: 'safety-ceiling' });
  });

  it('(e) the refusal names the ceiling value and the raise path', async () => {
    const provider = new MockProvider([{ content: 'x' }]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const { events } = await run(runtime, testBot(), { safetyCeilingTokens: 1000 });
    const msg = (events.find((e) => e.type === 'spend_cap_reached') as { message: string }).message;
    expect(msg).toContain('1000 tokens');
    expect(msg).toContain('KRIYADOT_SAFETY_CEILING_TOKENS');
    expect(msg).toContain('new session');
    expect(msg).toContain('sessionTokenCap');
  });

  it('(b) a normal multi-turn session under the DEFAULT ceiling never trips', async () => {
    const provider = new MockProvider([{ content: 'hello world' }]);
    const runtime = makeRuntime(provider, new FakeGateway());
    for (let i = 0; i < 5; i++) {
      const { events } = await run(runtime, testBot(), { sessionId: 's-normal' });
      expect(events.some((e) => e.type === 'spend_cap_reached')).toBe(false);
      expect(events.some((e) => e.type === 'done')).toBe(true);
    }
    expect(provider.calls).toHaveLength(5);
    // Session totals accumulate across turns (15 tokens per mock call).
    expect(runtime.sessionTokensUsed('s-normal')).toBe(75);
  });

  it('deliberate env 0 disables the ceiling (huge usage completes)', async () => {
    process.env[ENV_KEY] = '0';
    const provider = new MockProvider([usageStep(50_000_000)]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const { events } = await run(runtime, testBot(), {});
    expect(provider.calls).toHaveLength(1);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});

describe('per-session cap (H2 layer 2)', () => {
  it('(c) trips across turns, independently of any turn budget', async () => {
    // Each call reports 2000 tokens; projection per call is ~4100.
    // Cap 5000: turn 1 fits (0 + 4100 <= 5000, actual 2000), turn 2's
    // pre-flight sees 2000 prior + 4100 projected > 5000 and refuses —
    // even though turn 2 alone would fit and no turn budget exists.
    const provider = new MockProvider([usageStep(2000)]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const first = await run(runtime, testBot(), { sessionId: 's-cap', sessionTokenCap: 5000 });
    expect(first.events.some((e) => e.type === 'done')).toBe(true);
    const second = await run(runtime, testBot(), { sessionId: 's-cap', sessionTokenCap: 5000 });
    expect(provider.calls).toHaveLength(1);
    const cap = second.events.find((e) => e.type === 'spend_cap_reached');
    expect(cap).toMatchObject({ capKind: 'session-cap' });
    expect((cap as { message: string }).message).toContain('Session cap reached');
    expect((cap as { message: string }).message).toContain('5000 tokens');
    // A different session is unaffected.
    const other = await run(runtime, testBot(), { sessionId: 's-other', sessionTokenCap: 5000 });
    expect(other.events.some((e) => e.type === 'done')).toBe(true);
  });

  it('post-call backstop: provider-reported overshoot stops the turn', async () => {
    // Projection (~4100) fits the 5000 cap, but the provider reports
    // 6000 actual tokens — the backstop stops the turn after the call.
    const provider = new MockProvider([usageStep(6000)]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const { events } = await run(runtime, testBot(), { sessionId: 's-backstop', sessionTokenCap: 5000 });
    expect(provider.calls).toHaveLength(1);
    expect(events.find((e) => e.type === 'spend_cap_reached')).toMatchObject({ capKind: 'session-cap' });
    expect(events.some((e) => e.type === 'done')).toBe(false);
    expect(runtime.sessionTokensUsed('s-backstop')).toBe(6000);
  });
});

describe('(f) explicit opt-in maxBudgetUsd behaviour unchanged', () => {
  it('still blocks pre-call with capKind turn-budget on a priced model', async () => {
    const provider = new MockProvider([{ content: 'should never run' }]);
    const runtime = makeRuntime(provider, new FakeGateway(), 'openai');
    const { events } = await run(runtime, testBot('gpt-4o'), {
      sessionId: 's-budget',
      maxBudgetUsd: 0.00001,
    });
    expect(provider.calls).toHaveLength(0);
    expect(events.find((e) => e.type === 'spend_cap_reached')).toMatchObject({ capKind: 'turn-budget' });
  });

  it('still lets an affordable turn through', async () => {
    const provider = new MockProvider([{ content: 'done' }]);
    const runtime = makeRuntime(provider, new FakeGateway());
    const { events } = await run(runtime, testBot(), { sessionId: 's-budget-ok', maxBudgetUsd: 10 });
    expect(provider.calls).toHaveLength(1);
    expect(events.some((e) => e.type === 'done')).toBe(true);
  });
});
