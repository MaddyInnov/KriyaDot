// SPDX-License-Identifier: Apache-2.0
// Browser session manager — one live browser per profile, shared across
// the steps of a task.
//
// WHY THIS EXISTS (browser actuation build, 2026-12-07): the original
// browser_action tool built a NEW MockBrowserDriver on every call, so
// even with a real driver a multi-step task (navigate → fill → click →
// extract) could never work — each step would start on about:blank in a
// fresh browser, and cookies/logins could not survive a single step.
// This manager owns, per profile id (a bot id in the host):
//   - ONE BrowserDriver (real Playwright by default — see real.ts for the
//     selection contract; the mock is never silently substituted);
//   - a PERSISTENT Playwright context rooted at
//     <dataDir>/browser-profiles/<profileId>/ — the same layout the API
//     host documents for per-bot browser profiles (apps/api index.ts W4),
//     so cookies/localStorage/logins survive steps, tasks and restarts;
//   - ONE BrowserAutomation (the approval pipeline) bound to that driver,
//     so approval rows and execution share the live page.
// Takeover (BR-9) composes at the host layer: the API's hold registry
// blocks the action gate while a person holds the profile, and the
// persistent context is exactly the browser the person takes over — the
// driver keeps its page across the handback because nothing here tears
// the session down on a hold.

import { join } from 'node:path';
import { ModuleDb } from '../db.js';
import {
  BrowserAutomation,
  type BrowserDriver,
  type BrowserUploadFile,
  type NavigateResult,
} from './index.js';
import { selectBrowserDriver } from './real.js';

/**
 * Defers driver selection until the first real driver call. Staging an
 * approval must never launch (or require) a browser; the selection error
 * for a missing browser then surfaces exactly where it belongs — at the
 * first EXECUTE, as a loud refusal — instead of at request time or,
 * worse, as a silent mock.
 */
export class LazyBrowserDriver implements BrowserDriver {
  private delegate: BrowserDriver | null = null;

  constructor(private readonly create: () => BrowserDriver) {}

  private get(): BrowserDriver {
    if (!this.delegate) this.delegate = this.create();
    return this.delegate;
  }

  async navigate(url: string): Promise<NavigateResult> {
    return this.get().navigate(url);
  }
  async extractText(): Promise<string> {
    return this.get().extractText();
  }
  async screenshot(): Promise<Uint8Array> {
    return this.get().screenshot();
  }
  async click(selector: string): Promise<void> {
    const d = this.get();
    if (!d.click) throw new Error('the selected browser driver does not support click');
    await d.click(selector);
  }
  async fill(selector: string, text: string): Promise<void> {
    const d = this.get();
    if (!d.fill) throw new Error('the selected browser driver does not support fill');
    await d.fill(selector, text);
  }
  async press(key: string, selector?: string): Promise<void> {
    const d = this.get();
    if (!d.press) throw new Error('the selected browser driver does not support press');
    await d.press(key, selector);
  }
  async select(selector: string, values: string[]): Promise<void> {
    const d = this.get();
    if (!d.select) throw new Error('the selected browser driver does not support select');
    await d.select(selector, values);
  }
  async upload(selector: string, file: BrowserUploadFile): Promise<void> {
    const d = this.get();
    if (!d.upload) throw new Error('the selected browser driver does not support upload');
    await d.upload(selector, file);
  }
  async content(): Promise<string> {
    const d = this.get();
    if (!d.content) throw new Error('the selected browser driver does not support content');
    return d.content();
  }
  currentUrl(): string {
    return this.delegate?.currentUrl?.() ?? 'about:blank';
  }
  async close(): Promise<void> {
    if (this.delegate) {
      await this.delegate.close?.().catch(() => undefined);
      this.delegate = null;
    }
  }
}

/** Profile ids become directory names — keep them to a safe alphabet. */
export function sanitizeProfileId(profileId: string): string {
  const cleaned = profileId.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '');
  return cleaned === '' ? 'default' : cleaned.slice(0, 100);
}

export interface BrowserSessionManagerOptions {
  /** Host data dir; profiles live under <dataDir>/browser-profiles/. */
  dataDir: string;
  /**
   * Driver factory (tests inject the mock here). Default: the real
   * selection contract — selectBrowserDriver with a persistent profile
   * dir, which throws loudly when no real browser is available.
   */
  driverFactory?: (profileId: string, profileDir: string) => BrowserDriver;
  /** Shared module DB (default: <dataDir>/muse-modules.db, kept open). */
  db?: ModuleDb;
}

export class BrowserSessionManager {
  private readonly dataDir: string;
  private readonly driverFactory: (profileId: string, profileDir: string) => BrowserDriver;
  private readonly db: ModuleDb;
  private readonly ownsDb: boolean;
  private readonly sessions = new Map<string, BrowserAutomation>();

  constructor(opts: BrowserSessionManagerOptions) {
    this.dataDir = opts.dataDir;
    this.driverFactory =
      opts.driverFactory ??
      ((_profileId, profileDir) =>
        new LazyBrowserDriver(() => selectBrowserDriver({ profileDir })));
    this.ownsDb = opts.db === undefined;
    this.db = opts.db ?? new ModuleDb(join(opts.dataDir, 'muse-modules.db'));
  }

  /** On-disk persistent-profile directory for a profile id. */
  profileDir(profileId: string): string {
    return join(this.dataDir, 'browser-profiles', sanitizeProfileId(profileId));
  }

  /**
   * The approval pipeline bound to the profile's live driver. Created
   * lazily on first use and reused for the life of the manager, so page
   * state persists across tool calls. Driver selection errors (no real
   * browser installed) throw HERE, loudly, at first use.
   */
  automationFor(profileId: string): BrowserAutomation {
    const key = sanitizeProfileId(profileId);
    let automation = this.sessions.get(key);
    if (!automation) {
      const driver = this.driverFactory(profileId, this.profileDir(profileId));
      automation = new BrowserAutomation(this.db, driver);
      this.sessions.set(key, automation);
    }
    return automation;
  }

  /** True when a live session exists for the profile. */
  has(profileId: string): boolean {
    return this.sessions.has(sanitizeProfileId(profileId));
  }

  /** Close one profile's browser (the persistent profile dir survives). */
  async closeProfile(profileId: string): Promise<void> {
    const key = sanitizeProfileId(profileId);
    const automation = this.sessions.get(key);
    if (!automation) return;
    this.sessions.delete(key);
    await automation.browserDriver.close?.().catch(() => undefined);
  }

  /** Close every live browser (host shutdown). */
  async closeAll(): Promise<void> {
    const keys = [...this.sessions.keys()];
    for (const key of keys) {
      await this.closeProfile(key);
    }
    if (this.ownsDb) this.db.close();
  }
}
