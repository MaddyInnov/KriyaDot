// SPDX-License-Identifier: Apache-2.0
// END-TO-END PROOF for real browser actuation (2026-12-07): drives a REAL
// headless Chromium (PlaywrightBrowserDriver, persistent profile) through
// the full approval pipeline against a LOCAL fixture site served by this
// test — no external network, no paid usage.
//
// Flow proven: navigate → fill → select → upload → click submit →
// extract the rendered result → screenshot (real PNG bytes). A second
// test proves the persistent profile: localStorage written in one driver
// instance is still there after close + relaunch on the same profile dir.
//
// Skip contract: locally, when no Chromium build is downloaded, the suite
// skips (unit work must not require a 170 MB browser). In CI the browser
// is installed before tests (ci.yml build-test job) and a missing browser
// FAILS this file loudly instead of skipping — the gate must bite.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleDb } from '../db.js';
import { BrowserAutomation } from './index.js';
import { PlaywrightBrowserDriver, probePlaywright } from './real.js';

const probe = probePlaywright();
const inCI = process.env['CI'] === 'true';
if (!probe.available && inCI) {
  throw new Error(
    `browser e2e must run in CI but no Chromium is available: ${probe.reason ?? 'unknown reason'}`,
  );
}
const describeE2E = probe.available ? describe : describe.skip;

const FIXTURE_HTML = `<!doctype html>
<html><head><title>Fixture Form</title></head>
<body>
  <h1>Fixture Form</h1>
  <p id="visitor"></p>
  <form id="f">
    <label>Name <input id="name" name="name" type="text"></label>
    <label>Country
      <select id="country" name="country">
        <option value="US">United States</option>
        <option value="IN">India</option>
      </select>
    </label>
    <label>Attachment <input id="file" name="file" type="file"></label>
    <button id="remember" type="button">Remember me</button>
    <button id="submit" type="submit">Submit</button>
  </form>
  <div id="result"></div>
  <script>
    document.getElementById('visitor').textContent =
      'visitor: ' + (localStorage.getItem('visitor') || 'none');
    document.getElementById('remember').addEventListener('click', () => {
      localStorage.setItem('visitor', document.getElementById('name').value);
    });
    document.getElementById('f').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = document.getElementById('name').value;
      const country = document.getElementById('country').value;
      const file = document.getElementById('file').files[0];
      document.getElementById('result').textContent =
        'submitted: name=' + name + ' country=' + country + ' file=' + (file ? file.name : 'none');
    });
  </script>
</body></html>`;

describeE2E('browser actuation e2e (real Chromium, local fixture)', () => {
  let server: Server;
  let baseUrl: string;
  let dataDir: string;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('fixture server has no port');
    baseUrl = `http://127.0.0.1:${addr.port}/`;
    dataDir = mkdtempSync(join(tmpdir(), 'browser-e2e-'));
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function runApproved(
    automation: BrowserAutomation,
    input: Parameters<BrowserAutomation['request']>[0],
  ) {
    const { approvalId } = automation.request(input);
    automation.decide(approvalId, 'approved');
    return automation.execute(approvalId);
  }

  it('navigate → fill → select → upload → click → extract → screenshot', async () => {
    const profileDir = join(dataDir, 'browser-profiles', 'e2e-bot');
    const driver = new PlaywrightBrowserDriver({ profileDir, headless: true });
    const automation = new BrowserAutomation(new ModuleDb(':memory:'), driver);
    try {
      const nav = await runApproved(automation, { action: 'navigate', url: baseUrl });
      expect(nav.result).toMatchObject({ title: 'Fixture Form' });

      await runApproved(automation, { action: 'fill', payload: { selector: '#name', text: 'Ada Lovelace' } });
      await runApproved(automation, { action: 'select', payload: { selector: '#country', values: ['IN'] } });
      await runApproved(automation, {
        action: 'upload',
        payload: {
          selector: '#file',
          fileName: 'notes.txt',
          fileMimeType: 'text/plain',
          fileBytesBase64: Buffer.from('fixture upload bytes').toString('base64'),
        },
      });
      await runApproved(automation, { action: 'click', payload: { selector: '#submit' } });

      const extracted = await runApproved(automation, { action: 'extract_text' });
      const text = (extracted.result as { text: string }).text;
      expect(text).toContain('submitted: name=Ada Lovelace country=IN file=notes.txt');

      const shot = await runApproved(automation, { action: 'screenshot' });
      const bytes = (shot.result as { bytes: number[] }).bytes;
      expect(bytes.length).toBeGreaterThan(1000);
      // Real PNG magic from a real Chromium screenshot.
      expect(bytes.slice(0, 4)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    } finally {
      await driver.close();
    }
  }, 90_000);

  it('persistent profile: state survives close + relaunch on the same profile dir', async () => {
    const profileDir = join(dataDir, 'browser-profiles', 'e2e-bot-persist');
    const first = new PlaywrightBrowserDriver({ profileDir, headless: true });
    const a1 = new BrowserAutomation(new ModuleDb(':memory:'), first);
    try {
      await runApproved(a1, { action: 'navigate', url: baseUrl });
      await runApproved(a1, { action: 'fill', payload: { selector: '#name', text: 'Grace Hopper' } });
      await runApproved(a1, { action: 'click', payload: { selector: '#remember' } });
    } finally {
      await first.close();
    }
    const second = new PlaywrightBrowserDriver({ profileDir, headless: true });
    const a2 = new BrowserAutomation(new ModuleDb(':memory:'), second);
    try {
      await runApproved(a2, { action: 'navigate', url: baseUrl });
      const extracted = await runApproved(a2, { action: 'extract_text' });
      expect((extracted.result as { text: string }).text).toContain('visitor: Grace Hopper');
    } finally {
      await second.close();
    }
  }, 90_000);
});
