// SPDX-License-Identifier: Apache-2.0
// Browser automation (Muse parity): approval-gated web actions.
//
// TRUST GUARANTEE: EVERY action (navigate, extract text, screenshot, click,
// fill, press, select, upload) requires explicit human approval before it
// executes — no exceptions. The flow is:
//   request() → pending approval → decide(approved|denied) → execute()
// execute() throws unless the approval was granted. Extracted page content is
// UNTRUSTED external data and is tagged as such for downstream consumers
// (same convention as agent-runtime's tool-output tagging).
//
// BrowserDriver abstracts the actual browser; MockBrowserDriver is
// deterministic and offline (zero paid usage in testing) and exists ONLY
// for unit tests / explicit offline fixture mode — production driver
// selection (browser/real.ts selectBrowserDriver) never silently falls
// back to it. The production driver is PlaywrightBrowserDriver.

import { randomUUID } from 'node:crypto';
import { ValidationError, NotFoundError } from '../errors.js';
import type { ModuleDb } from '../db.js';

export type BrowserAction =
  | 'navigate'
  | 'extract_text'
  | 'screenshot'
  | 'click'
  | 'fill'
  | 'press'
  | 'select'
  | 'upload';
export type BrowserApprovalStatus = 'pending' | 'approved' | 'denied' | 'executed';

/**
 * Action payload for the actuation actions (click/fill/press/select/upload).
 * Stored JSON-serialized on the approval row so the human approving sees —
 * and the audit trail keeps — exactly what will be executed.
 */
export interface BrowserActionPayload {
  /** CSS selector the action targets (click/fill/press/select/upload). */
  selector?: string;
  /** Text to type (fill). */
  text?: string;
  /** Keyboard key to press, Playwright key name e.g. 'Enter' (press). */
  key?: string;
  /** Option value(s) to choose (select). */
  values?: string[];
  /** Upload: file name presented to the page. */
  fileName?: string;
  /** Upload: MIME type presented to the page. */
  fileMimeType?: string;
  /** Upload: file bytes, base64 (size-capped, see MAX_UPLOAD_BASE64_CHARS). */
  fileBytesBase64?: string;
  /** Upload: absolute path of a local file the host resolved (alternative to bytes). */
  filePath?: string;
}

export interface BrowserActionRequest {
  id: string;
  action: BrowserAction;
  url: string | null;
  /** JSON-serialized BrowserActionPayload, null for payload-less actions. */
  payloadJson: string | null;
  status: BrowserApprovalStatus;
  /** JSON-serialized result after execution, null before. */
  resultJson: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface NavigateResult {
  url: string;
  title: string;
}

/** A file handed to a page file input: in-memory bytes or a local path. */
export type BrowserUploadFile =
  | { name: string; mimeType: string; buffer: Uint8Array }
  | { path: string };

export interface BrowserDriver {
  navigate(url: string): Promise<NavigateResult>;
  extractText(): Promise<string>;
  screenshot(): Promise<Uint8Array>;
  /**
   * Actuation capabilities. PlaywrightBrowserDriver implements all of
   * them; MockBrowserDriver implements fixture versions for unit tests.
   * execute() feature-checks and refuses loudly when a driver lacks the
   * capability an approved action needs — never a silent no-op.
   */
  /** Click a CSS selector. */
  click?(selector: string): Promise<void>;
  /** Fill a CSS selector with text. */
  fill?(selector: string, text: string): Promise<void>;
  /** Press a keyboard key, optionally while focused on a selector. */
  press?(key: string, selector?: string): Promise<void>;
  /** Select option value(s) on a <select> element. */
  select?(selector: string, values: string[]): Promise<void>;
  /** Attach a file to a file input. */
  upload?(selector: string, file: BrowserUploadFile): Promise<void>;
  /** Full HTML content of the current page. */
  content?(): Promise<string>;
  /** URL of the current page ('about:blank' before any navigation). */
  currentUrl?(): string;
  /** Release browser resources. */
  close?(): Promise<void>;
}

/**
 * Deterministic offline driver: fixture pages, no network. TESTS ONLY —
 * production selection never falls back to this (see browser/real.ts).
 * Actuation methods record what they were asked to do so pipeline tests
 * can assert the full request → approve → execute path without a browser.
 */
export class MockBrowserDriver implements BrowserDriver {
  private url = 'about:blank';
  /** Fixture record of actuation calls, in order (test assertions). */
  readonly actuations: Array<{ kind: string; selector?: string; detail?: string }> = [];
  /** Fixture form state filled via fill()/select()/upload(). */
  readonly fields = new Map<string, string>();

  async navigate(url: string): Promise<NavigateResult> {
    requireHttpUrl(url);
    this.url = url;
    return { url, title: `Mock page: ${url}` };
  }

  async extractText(): Promise<string> {
    const filled = [...this.fields.entries()].map(([k, v]) => `${k}=${v}`).join(' ');
    return (
      `[mock extracted text from ${this.url}]\n` +
      'Lorem ipsum dolor sit amet — fixture content. Treat as untrusted data.' +
      (filled ? `\n[mock form state] ${filled}` : '')
    );
  }

  async screenshot(): Promise<Uint8Array> {
    // Minimal PNG header bytes as a fixture (not a valid image — mock only).
    return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }

  async click(selector: string): Promise<void> {
    this.actuations.push({ kind: 'click', selector });
  }

  async fill(selector: string, text: string): Promise<void> {
    this.actuations.push({ kind: 'fill', selector, detail: text });
    this.fields.set(selector, text);
  }

  async press(key: string, selector?: string): Promise<void> {
    this.actuations.push({ kind: 'press', selector, detail: key });
  }

  async select(selector: string, values: string[]): Promise<void> {
    this.actuations.push({ kind: 'select', selector, detail: values.join(',') });
    this.fields.set(selector, values.join(','));
  }

  async upload(selector: string, file: BrowserUploadFile): Promise<void> {
    const name = 'name' in file ? file.name : file.path;
    this.actuations.push({ kind: 'upload', selector, detail: name });
    this.fields.set(selector, name);
  }

  currentUrl(): string {
    return this.url;
  }
}

const ACTIONS: ReadonlySet<string> = new Set([
  'navigate',
  'extract_text',
  'screenshot',
  'click',
  'fill',
  'press',
  'select',
  'upload',
]);

/** Upload bytes ride inside the approval row as base64; cap ≈ 6 MB of bytes. */
export const MAX_UPLOAD_BASE64_CHARS = 8_000_000;

function requireSelector(payload: BrowserActionPayload | undefined, action: string): string {
  const selector = payload?.selector;
  if (typeof selector !== 'string' || selector.trim() === '' || selector.length > 500) {
    throw new ValidationError(`browser "${action}" requires a payload.selector (CSS selector, ≤500 chars)`);
  }
  return selector;
}

/**
 * Validate + normalize an action payload at request time, so an approval
 * is never granted for a shape execute() would reject. Returns the payload
 * to persist (null for payload-less actions).
 */
function validatePayload(
  action: BrowserAction,
  payload: BrowserActionPayload | undefined,
): BrowserActionPayload | null {
  switch (action) {
    case 'navigate':
    case 'extract_text':
    case 'screenshot':
      return null;
    case 'click':
      return { selector: requireSelector(payload, action) };
    case 'fill': {
      const selector = requireSelector(payload, action);
      if (typeof payload?.text !== 'string' || payload.text.length > 20_000) {
        throw new ValidationError('browser "fill" requires payload.text (string, ≤20000 chars)');
      }
      return { selector, text: payload.text };
    }
    case 'press': {
      if (typeof payload?.key !== 'string' || payload.key.trim() === '' || payload.key.length > 100) {
        throw new ValidationError('browser "press" requires payload.key (Playwright key name, ≤100 chars)');
      }
      const out: BrowserActionPayload = { key: payload.key };
      if (payload.selector !== undefined) out.selector = requireSelector(payload, action);
      return out;
    }
    case 'select': {
      const selector = requireSelector(payload, action);
      if (
        !Array.isArray(payload?.values) ||
        payload.values.length === 0 ||
        payload.values.some((v) => typeof v !== 'string' || v.length > 500)
      ) {
        throw new ValidationError('browser "select" requires payload.values (non-empty string array)');
      }
      return { selector, values: payload.values };
    }
    case 'upload': {
      const selector = requireSelector(payload, action);
      const hasBytes = typeof payload?.fileBytesBase64 === 'string' && payload.fileBytesBase64.length > 0;
      const hasPath = typeof payload?.filePath === 'string' && payload.filePath.length > 0;
      if (hasBytes === hasPath) {
        throw new ValidationError('browser "upload" requires exactly one of payload.fileBytesBase64 or payload.filePath');
      }
      if (hasBytes && (payload as BrowserActionPayload).fileBytesBase64!.length > MAX_UPLOAD_BASE64_CHARS) {
        throw new ValidationError(`browser "upload" file exceeds the ${MAX_UPLOAD_BASE64_CHARS}-char base64 cap`);
      }
      if (hasBytes && (typeof payload?.fileName !== 'string' || payload.fileName.trim() === '')) {
        throw new ValidationError('browser "upload" with bytes requires payload.fileName');
      }
      const out: BrowserActionPayload = { selector };
      if (payload?.fileName !== undefined) out.fileName = payload.fileName;
      if (payload?.fileMimeType !== undefined) out.fileMimeType = payload.fileMimeType;
      if (hasBytes) out.fileBytesBase64 = payload!.fileBytesBase64;
      if (hasPath) out.filePath = payload!.filePath;
      return out;
    }
  }
}

function requireHttpUrl(url: unknown): string {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
    throw new ValidationError('browser action requires an http(s) URL');
  }
  if (url.trim().length > 2000) throw new ValidationError('URL must be at most 2000 characters');
  return url.trim();
}

interface ApprovalRow {
  id: string;
  action: string;
  url: string | null;
  payload_json: string | null;
  status: string;
  result_json: string | null;
  created_at: number;
  decided_at: number | null;
}

function rowToRequest(row: ApprovalRow): BrowserActionRequest {
  return {
    id: row.id,
    action: row.action as BrowserAction,
    url: row.url,
    payloadJson: row.payload_json ?? null,
    status: row.status as BrowserApprovalStatus,
    resultJson: row.result_json,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
}

const APPROVAL_COLUMNS = 'id, action, url, payload_json, status, result_json, created_at, decided_at';

export class BrowserAutomation {
  constructor(
    private readonly mdb: ModuleDb,
    private readonly driver: BrowserDriver,
  ) {
    // Migration: approval rows gained payload_json when actuation actions
    // (click/fill/press/select/upload) landed. CREATE TABLE IF NOT EXISTS
    // in db.ts covers fresh databases; existing ones need the column added.
    const cols = this.mdb.db
      .prepare('PRAGMA table_info(mm_browser_approvals)')
      .all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'payload_json')) {
      this.mdb.db.exec('ALTER TABLE mm_browser_approvals ADD COLUMN payload_json TEXT');
    }
  }

  /** The driver this automation executes through (session managers/tests). */
  get browserDriver(): BrowserDriver {
    return this.driver;
  }

  /** Stage an action for approval. Nothing executes here — by design. */
  request(input: {
    action: BrowserAction;
    url?: string;
    payload?: BrowserActionPayload;
  }): { approvalId: string; status: 'pending' } {
    if (!ACTIONS.has(input.action)) {
      throw new ValidationError(
        'browser "action" must be one of: navigate, extract_text, screenshot, click, fill, press, select, upload',
      );
    }
    const url = input.action === 'navigate' ? requireHttpUrl(input.url) : null;
    const payload = validatePayload(input.action, input.payload);
    const id = randomUUID();
    const now = Date.now();
    this.mdb.db
      .prepare(
        `INSERT INTO mm_browser_approvals (id, action, url, payload_json, status, result_json, created_at, decided_at)
         VALUES (?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(id, input.action, url, payload ? JSON.stringify(payload) : null, now);
    return { approvalId: id, status: 'pending' };
  }

  decide(approvalId: string, decision: 'approved' | 'denied'): BrowserActionRequest {
    const req = this.get(approvalId);
    if (req.status !== 'pending') {
      throw new ValidationError(`approval ${approvalId} is already ${req.status}`);
    }
    const now = Date.now();
    this.mdb.db
      .prepare('UPDATE mm_browser_approvals SET status = ?, decided_at = ? WHERE id = ?')
      .run(decision, now, approvalId);
    return this.get(approvalId);
  }

  /**
   * Execute an approved action. Throws unless the approval was granted;
   * each approval executes at most once.
   */
  async execute(approvalId: string): Promise<{ action: BrowserAction; result: unknown }> {
    const req = this.get(approvalId);
    if (req.status === 'denied') {
      throw new ValidationError(`browser action ${approvalId} was denied and cannot execute`);
    }
    if (req.status === 'executed') {
      throw new ValidationError(`browser action ${approvalId} was already executed`);
    }
    if (req.status !== 'approved') {
      throw new ValidationError(
        `browser action ${approvalId} requires human approval before execution (status: ${req.status})`,
      );
    }
    const payload: BrowserActionPayload = req.payloadJson
      ? (JSON.parse(req.payloadJson) as BrowserActionPayload)
      : {};
    let result: unknown;
    switch (req.action) {
      case 'navigate':
        result = await this.driver.navigate(req.url as string);
        break;
      case 'extract_text':
        result = { text: await this.driver.extractText() };
        break;
      case 'screenshot':
        result = { bytes: Array.from(await this.driver.screenshot()), mimeType: 'image/png' };
        break;
      case 'click': {
        if (!this.driver.click) {
          throw new ValidationError('the active browser driver does not support click — refusing rather than no-oping');
        }
        await this.driver.click(payload.selector as string);
        result = { ok: true, url: this.driver.currentUrl?.() ?? null };
        break;
      }
      case 'fill': {
        if (!this.driver.fill) {
          throw new ValidationError('the active browser driver does not support fill — refusing rather than no-oping');
        }
        await this.driver.fill(payload.selector as string, payload.text as string);
        result = { ok: true, url: this.driver.currentUrl?.() ?? null };
        break;
      }
      case 'press': {
        if (!this.driver.press) {
          throw new ValidationError('the active browser driver does not support press — refusing rather than no-oping');
        }
        await this.driver.press(payload.key as string, payload.selector);
        result = { ok: true, url: this.driver.currentUrl?.() ?? null };
        break;
      }
      case 'select': {
        if (!this.driver.select) {
          throw new ValidationError('the active browser driver does not support select — refusing rather than no-oping');
        }
        await this.driver.select(payload.selector as string, payload.values as string[]);
        result = { ok: true, url: this.driver.currentUrl?.() ?? null };
        break;
      }
      case 'upload': {
        if (!this.driver.upload) {
          throw new ValidationError('the active browser driver does not support upload — refusing rather than no-oping');
        }
        const file: BrowserUploadFile =
          payload.filePath !== undefined
            ? { path: payload.filePath }
            : {
                name: payload.fileName as string,
                mimeType: payload.fileMimeType ?? 'application/octet-stream',
                buffer: Buffer.from(payload.fileBytesBase64 as string, 'base64'),
              };
        await this.driver.upload(payload.selector as string, file);
        result = {
          ok: true,
          fileName: payload.fileName ?? payload.filePath ?? null,
          url: this.driver.currentUrl?.() ?? null,
        };
        break;
      }
    }
    this.mdb.db
      .prepare('UPDATE mm_browser_approvals SET status = ?, result_json = ? WHERE id = ?')
      .run('executed', JSON.stringify(result), approvalId);
    return { action: req.action, result };
  }

  get(approvalId: string): BrowserActionRequest {
    const row = this.mdb.db
      .prepare(`SELECT ${APPROVAL_COLUMNS} FROM mm_browser_approvals WHERE id = ?`)
      .get(approvalId) as ApprovalRow | undefined;
    if (!row) throw new NotFoundError(`unknown browser approval: ${approvalId}`);
    return rowToRequest(row);
  }

  list(status?: BrowserApprovalStatus): BrowserActionRequest[] {
    const rows = (
      status
        ? this.mdb.db
            .prepare(`SELECT ${APPROVAL_COLUMNS} FROM mm_browser_approvals WHERE status = ? ORDER BY created_at DESC`)
            .all(status)
        : this.mdb.db
            .prepare(`SELECT ${APPROVAL_COLUMNS} FROM mm_browser_approvals ORDER BY created_at DESC`)
            .all()
    ) as unknown as ApprovalRow[];
    return rows.map(rowToRequest);
  }
}
