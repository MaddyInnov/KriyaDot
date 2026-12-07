// SPDX-License-Identifier: Apache-2.0
// REAL browser driver — foreground control of a real Chromium via Playwright.
//
// SELECTION CONTRACT (browser actuation build, 2026-12-07 — closes audit
// §(d)): the real driver is the DEFAULT. selectBrowserDriver() probes for
// the playwright package AND a downloaded Chromium build:
//   - present → PlaywrightBrowserDriver (real browsing);
//   - absent  → selection THROWS an actionable error. A bot told to browse
//     must browse or refuse loudly — it must NEVER be silently handed the
//     deterministic mock and report fixture results as real browsing.
// MockBrowserDriver remains available ONLY when explicitly requested
// (BROWSER_DRIVER=mock, unit tests / offline fixture development).
//
// Modes (env BROWSER_DRIVER): 'auto' (default, probe) | 'real' (force the
// Playwright driver; missing pieces surface as actionable errors at action
// time) | 'mock' (explicit fixture mode). Legacy BROWSER_REAL=1 still maps
// to 'real'; BROWSER_REAL=0 maps to 'mock'.
//
// Every action still flows through the BrowserAutomation request → approve
// → execute pipeline (approval-gated, audited) — the driver choice changes
// WHAT executes, not WHETHER approval is required. The host additionally
// composes the BR-13/BR-7/BR-11 action gate (apps/api BrowserActionGate)
// before staging actions; see browser/session.ts and tools.ts.
//
// Playwright is a REAL dependency of this package (package.json), lazy-
// required on first use so importing this module never starts a browser.
// Browser binaries are provisioned the standard Playwright way:
//   npx playwright install chromium
// A per-profile persistent context (profileDir) keeps cookies/localStorage
// across the steps of a task and across restarts — the same on-disk layout
// the API host uses for per-bot browser profiles
// (<dataDir>/browser-profiles/<botId>/).

import { existsSync } from 'node:fs';
import { MockBrowserDriver } from './index.js';
import type { BrowserDriver, BrowserUploadFile, NavigateResult } from './index.js';

// This package compiles to CommonJS, so bare require() is available at
// runtime. The playwright require is lazy (inside loadPlaywright) so the
// module imports cleanly even before `playwright install` has run.
declare const require: NodeRequire;

/** Legacy env var: BROWSER_REAL=1 forces the real driver, =0 forces mock. */
export const BROWSER_REAL_ENV = 'BROWSER_REAL';
/** Env var selecting the driver mode: 'auto' | 'real' | 'mock'. */
export const BROWSER_DRIVER_ENV = 'BROWSER_DRIVER';

export type BrowserDriverMode = 'auto' | 'real' | 'mock';

interface PlaywrightPage {
  goto(url: string, opts?: { waitUntil?: string; timeout?: number }): Promise<unknown>;
  title(): Promise<string>;
  url(): string;
  textContent(selector: string): Promise<string | null>;
  screenshot(opts?: { type?: string }): Promise<Buffer>;
  click(selector: string, opts?: { timeout?: number }): Promise<void>;
  fill(selector: string, text: string, opts?: { timeout?: number }): Promise<void>;
  press(selector: string, key: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(
    selector: string,
    values: string | string[],
    opts?: { timeout?: number },
  ): Promise<string[]>;
  setInputFiles(
    selector: string,
    files:
      | string
      | { name: string; mimeType: string; buffer: Buffer },
    opts?: { timeout?: number },
  ): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  content(): Promise<string>;
  close(): Promise<void>;
}

interface PlaywrightBrowser {
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightContext {
  pages(): PlaywrightPage[];
  newPage(): Promise<PlaywrightPage>;
  close(): Promise<void>;
}

interface PlaywrightChromium {
  launch(opts?: { headless?: boolean; timeout?: number }): Promise<PlaywrightBrowser>;
  launchPersistentContext(
    userDataDir: string,
    opts?: { headless?: boolean; timeout?: number },
  ): Promise<PlaywrightContext>;
  executablePath(): string;
}

function loadPlaywright(): { chromium: PlaywrightChromium } {
  try {
    return require('playwright') as { chromium: PlaywrightChromium };
  } catch (err) {
    throw new Error(
      'The "playwright" package could not be loaded from this install. Browser actuation needs it: ' +
        'run `npm install` in the KriyaDot workspace, then `npx playwright install chromium` ' +
        'to fetch the browser build. For the standalone binary/sidecar (which keeps playwright ' +
        'external), place a playwright install in a node_modules directory next to the binary. ' +
        `Original error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export interface PlaywrightProbe {
  available: boolean;
  /** Actionable explanation when unavailable (never a silent fallback). */
  reason?: string;
  executablePath?: string;
}

/**
 * Probe whether real browsing can actually run here: playwright package
 * resolvable AND its Chromium build downloaded. Used by driver selection
 * and by status surfaces that must report the truth about the install.
 */
export function probePlaywright(): PlaywrightProbe {
  let chromium: PlaywrightChromium;
  try {
    chromium = loadPlaywright().chromium;
  } catch (err) {
    return { available: false, reason: err instanceof Error ? err.message : String(err) };
  }
  let exe: string;
  try {
    exe = chromium.executablePath();
  } catch (err) {
    return {
      available: false,
      reason: `playwright is installed but its Chromium path could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!existsSync(exe)) {
    return {
      available: false,
      executablePath: exe,
      reason:
        `playwright is installed but the Chromium browser build is not downloaded (expected at ${exe}). ` +
        'Run: npx playwright install chromium',
    };
  }
  return { available: true, executablePath: exe };
}

function requireHttpUrl(url: string): string {
  if (!/^https?:\/\//i.test(url.trim())) {
    throw new Error('browser driver requires an http(s) URL');
  }
  return url.trim();
}

export interface PlaywrightDriverOptions {
  /** Override headed/headless (default: headless unless PLAYWRIGHT_HEADED=1). */
  headless?: boolean;
  /** Navigation/action timeout ms. */
  timeoutMs?: number;
  /**
   * Persistent-context profile directory (cookies/localStorage survive
   * across steps and restarts). When set, the driver launches a
   * persistent context bound to this directory instead of an ephemeral
   * browser.
   */
  profileDir?: string;
}

/**
 * Real foreground browser driver backed by Playwright Chromium.
 * One context + one page, reused across actions; close() releases them.
 */
export class PlaywrightBrowserDriver implements BrowserDriver {
  private browser: PlaywrightBrowser | null = null;
  private context: PlaywrightContext | null = null;
  private page: PlaywrightPage | null = null;
  private readonly headless: boolean;
  private readonly timeoutMs: number;
  private readonly profileDir?: string;

  constructor(opts: PlaywrightDriverOptions = {}) {
    this.headless = opts.headless ?? process.env['PLAYWRIGHT_HEADED'] !== '1';
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.profileDir = opts.profileDir;
  }

  private async ensurePage(): Promise<PlaywrightPage> {
    if (this.page) return this.page;
    const { chromium } = loadPlaywright();
    try {
      if (this.profileDir) {
        this.context = await chromium.launchPersistentContext(this.profileDir, {
          headless: this.headless,
          timeout: this.timeoutMs,
        });
        const existing = this.context.pages();
        this.page = existing[0] ?? (await this.context.newPage());
      } else {
        this.browser = await chromium.launch({ headless: this.headless, timeout: this.timeoutMs });
        this.page = await this.browser.newPage();
      }
    } catch (err) {
      throw new Error(
        'Playwright could not launch Chromium. ' +
          'Run: npx playwright install chromium. ' +
          `Original error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return this.page;
  }

  async navigate(url: string): Promise<NavigateResult> {
    const target = requireHttpUrl(url);
    const page = await this.ensurePage();
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
    return { url: page.url(), title: await page.title() };
  }

  async extractText(): Promise<string> {
    const page = await this.ensurePage();
    return (await page.textContent('body')) ?? '';
  }

  async screenshot(): Promise<Uint8Array> {
    const page = await this.ensurePage();
    const buf = await page.screenshot({ type: 'png' });
    return new Uint8Array(buf);
  }

  async click(selector: string): Promise<void> {
    const page = await this.ensurePage();
    await page.click(selector, { timeout: this.timeoutMs });
  }

  async fill(selector: string, text: string): Promise<void> {
    const page = await this.ensurePage();
    await page.fill(selector, text, { timeout: this.timeoutMs });
  }

  async press(key: string, selector?: string): Promise<void> {
    const page = await this.ensurePage();
    if (selector) {
      await page.press(selector, key, { timeout: this.timeoutMs });
    } else {
      await page.keyboard.press(key);
    }
  }

  async select(selector: string, values: string[]): Promise<void> {
    const page = await this.ensurePage();
    await page.selectOption(selector, values, { timeout: this.timeoutMs });
  }

  async upload(selector: string, file: BrowserUploadFile): Promise<void> {
    const page = await this.ensurePage();
    if ('path' in file) {
      await page.setInputFiles(selector, file.path, { timeout: this.timeoutMs });
    } else {
      await page.setInputFiles(
        selector,
        { name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.buffer) },
        { timeout: this.timeoutMs },
      );
    }
  }

  async content(): Promise<string> {
    const page = await this.ensurePage();
    return page.content();
  }

  currentUrl(): string {
    return this.page ? this.page.url() : 'about:blank';
  }

  async close(): Promise<void> {
    this.page = null;
    if (this.context) {
      await this.context.close().catch(() => undefined);
      this.context = null;
    }
    if (this.browser) {
      await this.browser.close().catch(() => undefined);
      this.browser = null;
    }
  }
}

/** Resolve the configured driver mode from explicit opts, then env. */
export function resolveBrowserDriverMode(opts: { mode?: BrowserDriverMode } = {}): BrowserDriverMode {
  if (opts.mode) return opts.mode;
  const fromEnv = process.env[BROWSER_DRIVER_ENV];
  if (fromEnv === 'auto' || fromEnv === 'real' || fromEnv === 'mock') return fromEnv;
  if (process.env[BROWSER_REAL_ENV] === '1') return 'real';
  if (process.env[BROWSER_REAL_ENV] === '0') return 'mock';
  return 'auto';
}

export interface SelectBrowserDriverOptions extends PlaywrightDriverOptions {
  mode?: BrowserDriverMode;
}

/**
 * Select the browser driver.
 * - 'mock' (explicit only) → MockBrowserDriver fixture.
 * - 'real' → PlaywrightBrowserDriver (errors surface at action time with
 *   actionable install instructions).
 * - 'auto' (default) → probe: real driver when Playwright + Chromium are
 *   actually present; otherwise THROW — a loud, actionable refusal, never
 *   a silent mock fallback.
 */
export function selectBrowserDriver(opts: SelectBrowserDriverOptions = {}): BrowserDriver {
  const mode = resolveBrowserDriverMode(opts);
  if (mode === 'mock') {
    return new MockBrowserDriver();
  }
  if (mode === 'real') {
    return new PlaywrightBrowserDriver(opts);
  }
  const probe = probePlaywright();
  if (!probe.available) {
    throw new Error(
      'Real browser actuation is unavailable on this install and will not be faked with the ' +
        `mock driver. ${probe.reason ?? ''} ` +
        'If you only need offline fixture behaviour (tests/development), set BROWSER_DRIVER=mock explicitly.',
    );
  }
  return new PlaywrightBrowserDriver(opts);
}

/** True when actions would execute against a real Chromium (for status endpoints). */
export function isRealBrowserDriverActive(): boolean {
  const mode = resolveBrowserDriverMode();
  if (mode === 'real') return true;
  if (mode === 'mock') return false;
  return probePlaywright().available;
}
