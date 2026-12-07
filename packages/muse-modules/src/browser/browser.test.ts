// SPDX-License-Identifier: Apache-2.0
import { describe, it, expect, beforeEach } from 'vitest';
import { ModuleDb } from '../db.js';
import { ValidationError, NotFoundError } from '../errors.js';
import { BrowserAutomation, MockBrowserDriver } from './index.js';

describe('BrowserAutomation approval gating', () => {
  let db: ModuleDb;
  let automation: BrowserAutomation;

  beforeEach(() => {
    db = new ModuleDb(':memory:');
    automation = new BrowserAutomation(db, new MockBrowserDriver());
  });

  it('request() stages a pending approval without executing', () => {
    const { approvalId, status } = automation.request({ action: 'navigate', url: 'https://example.com' });
    expect(status).toBe('pending');
    expect(automation.get(approvalId).status).toBe('pending');
    expect(automation.get(approvalId).resultJson).toBeNull();
  });

  it('execute() refuses without approval', async () => {
    const { approvalId } = automation.request({ action: 'extract_text' });
    await expect(automation.execute(approvalId)).rejects.toThrow(/requires human approval/);
  });

  it('denied actions can never execute', async () => {
    const { approvalId } = automation.request({ action: 'screenshot' });
    automation.decide(approvalId, 'denied');
    await expect(automation.execute(approvalId)).rejects.toThrow(/denied/);
  });

  it('approved actions execute exactly once', async () => {
    const { approvalId } = automation.request({ action: 'navigate', url: 'https://example.com' });
    automation.decide(approvalId, 'approved');
    const { action, result } = await automation.execute(approvalId);
    expect(action).toBe('navigate');
    expect(result).toMatchObject({ url: 'https://example.com' });
    await expect(automation.execute(approvalId)).rejects.toThrow(/already executed/);
  });

  it('extract_text returns fixture text', async () => {
    const { approvalId } = automation.request({ action: 'extract_text' });
    automation.decide(approvalId, 'approved');
    const { result } = await automation.execute(approvalId);
    expect((result as { text: string }).text).toContain('mock extracted text');
  });

  it('navigate requires an http(s) URL', () => {
    expect(() => automation.request({ action: 'navigate', url: 'ftp://x' })).toThrow(ValidationError);
    expect(() => automation.request({ action: 'navigate' })).toThrow(ValidationError);
  });

  it('double decision is rejected; unknown approval is NotFound', () => {
    const { approvalId } = automation.request({ action: 'screenshot' });
    automation.decide(approvalId, 'approved');
    expect(() => automation.decide(approvalId, 'denied')).toThrow(ValidationError);
    expect(() => automation.get('nope')).toThrow(NotFoundError);
  });

  it('lists approvals by status', () => {
    automation.request({ action: 'navigate', url: 'https://a.example' });
    automation.request({ action: 'screenshot' });
    expect(automation.list('pending')).toHaveLength(2);
    expect(automation.list()).toHaveLength(2);
  });
});

describe('BrowserAutomation actuation actions (click/fill/press/select/upload)', () => {
  let db: ModuleDb;
  let driver: MockBrowserDriver;
  let automation: BrowserAutomation;

  beforeEach(() => {
    db = new ModuleDb(':memory:');
    driver = new MockBrowserDriver();
    automation = new BrowserAutomation(db, driver);
  });

  async function runApproved(input: Parameters<BrowserAutomation['request']>[0]) {
    const { approvalId } = automation.request(input);
    automation.decide(approvalId, 'approved');
    return automation.execute(approvalId);
  }

  it('persists the payload on the approval row for the approver to see', () => {
    const { approvalId } = automation.request({
      action: 'fill',
      payload: { selector: '#email', text: 'a@b.example' },
    });
    const req = automation.get(approvalId);
    expect(JSON.parse(req.payloadJson as string)).toEqual({ selector: '#email', text: 'a@b.example' });
  });

  it('fill executes through the driver after approval', async () => {
    const { result } = await runApproved({ action: 'fill', payload: { selector: '#name', text: 'Ada' } });
    expect(result).toMatchObject({ ok: true });
    expect(driver.fields.get('#name')).toBe('Ada');
    expect(driver.actuations).toEqual([{ kind: 'fill', selector: '#name', detail: 'Ada' }]);
  });

  it('click, press and select execute in order', async () => {
    await runApproved({ action: 'click', payload: { selector: '#go' } });
    await runApproved({ action: 'press', payload: { key: 'Enter', selector: '#q' } });
    await runApproved({ action: 'select', payload: { selector: '#country', values: ['IN'] } });
    expect(driver.actuations.map((a) => a.kind)).toEqual(['click', 'press', 'select']);
    expect(driver.fields.get('#country')).toBe('IN');
  });

  it('upload with bytes executes with the decoded file', async () => {
    const bytes = Buffer.from('hello upload').toString('base64');
    const { result } = await runApproved({
      action: 'upload',
      payload: { selector: '#file', fileName: 'note.txt', fileMimeType: 'text/plain', fileBytesBase64: bytes },
    });
    expect(result).toMatchObject({ ok: true, fileName: 'note.txt' });
    expect(driver.fields.get('#file')).toBe('note.txt');
  });

  it('upload with a host-resolved path executes by path', async () => {
    const { result } = await runApproved({
      action: 'upload',
      payload: { selector: '#file', filePath: '/tmp/fixture.bin' },
    });
    expect(result).toMatchObject({ ok: true, fileName: '/tmp/fixture.bin' });
  });

  it('actuation still requires approval — no approval, no actuation', async () => {
    const { approvalId } = automation.request({ action: 'click', payload: { selector: '#go' } });
    await expect(automation.execute(approvalId)).rejects.toThrow(/requires human approval/);
    expect(driver.actuations).toHaveLength(0);
  });

  it('rejects malformed payloads at request time', () => {
    expect(() => automation.request({ action: 'click' })).toThrow(ValidationError);
    expect(() => automation.request({ action: 'fill', payload: { selector: '#x' } })).toThrow(ValidationError);
    expect(() => automation.request({ action: 'press', payload: {} })).toThrow(ValidationError);
    expect(() => automation.request({ action: 'select', payload: { selector: '#s', values: [] } })).toThrow(ValidationError);
    expect(() => automation.request({ action: 'upload', payload: { selector: '#f' } })).toThrow(ValidationError);
    expect(() =>
      automation.request({
        action: 'upload',
        payload: { selector: '#f', filePath: '/tmp/a', fileBytesBase64: 'AA==', fileName: 'a' },
      }),
    ).toThrow(ValidationError);
  });

  it('refuses loudly when the driver lacks the approved capability', async () => {
    const bareDb = new ModuleDb(':memory:');
    const bare = new BrowserAutomation(bareDb, {
      navigate: async (url: string) => ({ url, title: '' }),
      extractText: async () => '',
      screenshot: async () => new Uint8Array(),
    });
    const { approvalId } = bare.request({ action: 'click', payload: { selector: '#x' } });
    bare.decide(approvalId, 'approved');
    await expect(bare.execute(approvalId)).rejects.toThrow(/does not support click/);
  });
});
