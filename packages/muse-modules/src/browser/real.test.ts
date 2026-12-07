// SPDX-License-Identifier: Apache-2.0
// Tests for the real browser driver selection contract (2026-12-07):
// real by default when Playwright + Chromium are actually present, loud
// refusal when they are not, mock ONLY when explicitly requested.
// The Playwright LAUNCH path itself is covered by e2e.test.ts against a
// local fixture site; here we test selection + error shapes without
// launching a browser.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  PlaywrightBrowserDriver,
  selectBrowserDriver,
  isRealBrowserDriverActive,
  probePlaywright,
  resolveBrowserDriverMode,
  BROWSER_REAL_ENV,
  BROWSER_DRIVER_ENV,
} from './real.js';
import { MockBrowserDriver } from './index.js';
import type { BrowserDriver } from './index.js';

const ENV = process.env as Record<string, string | undefined>;
let savedReal: string | undefined;
let savedDriver: string | undefined;

beforeEach(() => {
  savedReal = ENV[BROWSER_REAL_ENV];
  savedDriver = ENV[BROWSER_DRIVER_ENV];
  delete ENV[BROWSER_REAL_ENV];
  delete ENV[BROWSER_DRIVER_ENV];
});

afterEach(() => {
  if (savedReal === undefined) delete ENV[BROWSER_REAL_ENV];
  else ENV[BROWSER_REAL_ENV] = savedReal;
  if (savedDriver === undefined) delete ENV[BROWSER_DRIVER_ENV];
  else ENV[BROWSER_DRIVER_ENV] = savedDriver;
});

describe('driver mode resolution', () => {
  it('defaults to auto; legacy BROWSER_REAL still maps', () => {
    expect(resolveBrowserDriverMode()).toBe('auto');
    ENV[BROWSER_REAL_ENV] = '1';
    expect(resolveBrowserDriverMode()).toBe('real');
    ENV[BROWSER_REAL_ENV] = '0';
    expect(resolveBrowserDriverMode()).toBe('mock');
    delete ENV[BROWSER_REAL_ENV];
    ENV[BROWSER_DRIVER_ENV] = 'mock';
    expect(resolveBrowserDriverMode()).toBe('mock');
    expect(resolveBrowserDriverMode({ mode: 'real' })).toBe('real');
  });
});

describe('selectBrowserDriver', () => {
  it('returns the mock ONLY when explicitly requested', () => {
    expect(selectBrowserDriver({ mode: 'mock' })).toBeInstanceOf(MockBrowserDriver);
    ENV[BROWSER_DRIVER_ENV] = 'mock';
    expect(selectBrowserDriver()).toBeInstanceOf(MockBrowserDriver);
    expect(isRealBrowserDriverActive()).toBe(false);
  });

  it('auto mode returns the real driver when the probe passes, and refuses loudly when it cannot', () => {
    const probe = probePlaywright();
    if (probe.available) {
      expect(selectBrowserDriver()).toBeInstanceOf(PlaywrightBrowserDriver);
      expect(isRealBrowserDriverActive()).toBe(true);
    } else {
      // No silent mock fallback: selection must throw an actionable error.
      expect(() => selectBrowserDriver()).toThrow(/will not be faked with the mock driver/);
      expect(isRealBrowserDriverActive()).toBe(false);
    }
  });

  it('real mode returns a Playwright driver exposing the full actuation surface', () => {
    const driver = selectBrowserDriver({ mode: 'real' });
    expect(driver).toBeInstanceOf(PlaywrightBrowserDriver);
    expect(typeof driver.click).toBe('function');
    expect(typeof driver.fill).toBe('function');
    expect(typeof driver.press).toBe('function');
    expect(typeof driver.select).toBe('function');
    expect(typeof driver.upload).toBe('function');
    expect(typeof driver.content).toBe('function');
    expect(typeof driver.close).toBe('function');
    expect(driver.currentUrl?.()).toBe('about:blank');
    // The fixture mock also implements actuation (fixture semantics), but
    // it is only reachable via the explicit mock mode above.
    const mockAsDriver: BrowserDriver = new MockBrowserDriver();
    expect(typeof mockAsDriver.click).toBe('function');
  });

  it('rejects non-http(s) URLs before touching playwright', async () => {
    const driver = new PlaywrightBrowserDriver();
    await expect(driver.navigate('file:///etc/passwd')).rejects.toThrow(/http\(s\)/);
  });
});

describe('probePlaywright', () => {
  it('reports an actionable reason when unavailable', () => {
    const probe = probePlaywright();
    if (!probe.available) {
      expect(probe.reason).toMatch(/playwright install chromium|npm install/);
    } else {
      expect(probe.executablePath).toBeTruthy();
    }
  });
});
