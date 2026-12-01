// SPDX-License-Identifier: Apache-2.0
// D2 (OpenMausBot v0.1.161 delta): delegate file hand-off — the pure
// attachment composer. Workspace confinement is the security property:
// nothing outside the delegating bot's workspace can be handed over,
// and a bad attachment fails the whole call loudly instead of silently
// delegating without the file.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { composeDelegateAttachments, DELEGATE_MAX_FILES } from '../src/tools/delegate.js';

describe('composeDelegateAttachments', () => {
  let ws: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), 'delegate-files-'));
    writeFileSync(join(ws, 'notes.md'), '# Hello\nworld');
    mkdirSync(join(ws, 'sub'));
    writeFileSync(join(ws, 'sub', 'data.bin'), Buffer.from([0x01, 0x00, 0x02])); // binary (NUL)
    writeFileSync(join(ws, 'big.txt'), 'x'.repeat(40 * 1024)); // > 32 KiB inline cap
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it('returns undefined for no files', () => {
    expect(composeDelegateAttachments(undefined, ws)).toBeUndefined();
    expect(composeDelegateAttachments([], ws)).toBeUndefined();
  });

  it('inlines small text files and references large/binary files by path', () => {
    const out = composeDelegateAttachments(['notes.md', 'sub/data.bin', 'big.txt'], ws);
    expect(out?.count).toBe(3);
    expect(out?.block).toContain('ATTACHED FILES');
    expect(out?.block).toContain('# Hello');
    expect(out?.block).toContain('notes.md (13 bytes, content inlined)');
    expect(out?.block).toContain('sub/data.bin (3 bytes — read it from the workspace');
    expect(out?.block).toContain('big.txt (40960 bytes — read it from the workspace');
  });

  it('refuses absolute paths, escapes, missing files and directories', () => {
    expect(() => composeDelegateAttachments(['/etc/passwd'], ws)).toThrow(/workspace-relative/);
    expect(() => composeDelegateAttachments(['../secret.txt'], ws)).toThrow(/escapes the workspace/);
    expect(() => composeDelegateAttachments(['nope.txt'], ws)).toThrow(/does not exist/);
    expect(() => composeDelegateAttachments(['sub'], ws)).toThrow(/does not exist/);
  });

  it('enforces the file-count cap and the workspace requirement', () => {
    const many = Array.from({ length: DELEGATE_MAX_FILES + 1 }, () => 'notes.md');
    expect(() => composeDelegateAttachments(many, ws)).toThrow(/at most 5 files/);
    expect(() => composeDelegateAttachments(['notes.md'], undefined)).toThrow(/needs a workspace/);
    expect(() => composeDelegateAttachments('notes.md', ws)).toThrow(/must be an array/);
  });
});
