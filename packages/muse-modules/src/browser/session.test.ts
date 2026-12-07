// SPDX-License-Identifier: Apache-2.0
// BrowserSessionManager: one live driver per profile, persistent profile
// dirs, shared approval pipeline. Uses the mock driver factory — the real
// Playwright path is covered by e2e.test.ts.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserSessionManager, sanitizeProfileId } from './session.js';
import { MockBrowserDriver, type BrowserDriver } from './index.js';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'browser-session-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe('sanitizeProfileId', () => {
  it('keeps safe ids and neutralizes path tricks', () => {
    expect(sanitizeProfileId('bot-1')).toBe('bot-1');
    expect(sanitizeProfileId('../etc')).toBe('_etc');
    expect(sanitizeProfileId('a/b c')).toBe('a_b_c');
    expect(sanitizeProfileId('')).toBe('default');
  });
});

describe('BrowserSessionManager', () => {
  it('reuses one automation (and one driver) per profile across calls', () => {
    const made: BrowserDriver[] = [];
    const manager = new BrowserSessionManager({
      dataDir: tempDir(),
      driverFactory: () => {
        const d = new MockBrowserDriver();
        made.push(d);
        return d;
      },
    });
    const a1 = manager.automationFor('bot-1');
    const a2 = manager.automationFor('bot-1');
    const b = manager.automationFor('bot-2');
    expect(a1).toBe(a2);
    expect(b).not.toBe(a1);
    expect(made).toHaveLength(2);
    expect(manager.has('bot-1')).toBe(true);
    expect(manager.has('bot-3')).toBe(false);
  });

  it('keeps page state across steps of a task (the multi-step property)', async () => {
    const manager = new BrowserSessionManager({
      dataDir: tempDir(),
      driverFactory: () => new MockBrowserDriver(),
    });
    const automation = manager.automationFor('bot-1');
    const run = async (input: Parameters<typeof automation.request>[0]) => {
      const { approvalId } = automation.request(input);
      automation.decide(approvalId, 'approved');
      return automation.execute(approvalId);
    };
    await run({ action: 'navigate', url: 'https://fixture.example/form' });
    await run({ action: 'fill', payload: { selector: '#name', text: 'Ada' } });
    const { result } = await run({ action: 'extract_text' });
    // The extract step sees the fill step's state: same live session.
    expect((result as { text: string }).text).toContain('#name=Ada');
    await manager.closeAll();
  });

  it('roots persistent profiles under <dataDir>/browser-profiles/<profile>', () => {
    const dataDir = tempDir();
    const manager = new BrowserSessionManager({
      dataDir,
      driverFactory: () => new MockBrowserDriver(),
    });
    expect(manager.profileDir('bot-1')).toBe(join(dataDir, 'browser-profiles', 'bot-1'));
  });

  it('closeProfile releases the driver and forgets the session', async () => {
    const manager = new BrowserSessionManager({
      dataDir: tempDir(),
      driverFactory: () => new MockBrowserDriver(),
    });
    manager.automationFor('bot-1');
    await manager.closeProfile('bot-1');
    expect(manager.has('bot-1')).toBe(false);
    // A later call builds a fresh session.
    const again = manager.automationFor('bot-1');
    expect(again).toBeDefined();
    await manager.closeAll();
  });
});
