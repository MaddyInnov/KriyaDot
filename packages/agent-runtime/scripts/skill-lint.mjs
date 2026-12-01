// SPDX-License-Identifier: Apache-2.0
/**
 * Runnable skill lint (H1): lints the shipped seed skill library (or a
 * directory passed as argv[2]) with stored dense summaries REQUIRED —
 * missing index data, a missing dense field, an over-budget dense
 * summary, or malformed frontmatter are hard errors (exit 1).
 *
 * The same lint runs inside the package test suite
 * (test/skill-tiers.test.ts), which is what CI gates on; this script is
 * the standalone/manual entry point.
 *
 * Usage: npm run build && node scripts/skill-lint.mjs [skillsDir]
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintSkillLibrary } from '../dist/skill-tiers.js';

const here = dirname(fileURLToPath(import.meta.url));
const dir = process.argv[2] ?? join(here, '..', '..', '..', 'seed', 'skills');
const files = [];
for (const entry of readdirSync(dir, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.md')) {
    files.push({ label: entry.name.slice(0, -3), rawText: readFileSync(join(dir, entry.name), 'utf8') });
  } else if (entry.isDirectory() && existsSync(join(dir, entry.name, 'SKILL.md'))) {
    files.push({ label: entry.name, rawText: readFileSync(join(dir, entry.name, 'SKILL.md'), 'utf8') });
  }
}
const result = lintSkillLibrary(files, { requireStoredDense: true });
for (const issue of result.issues) {
  console.log(`${issue.severity.toUpperCase()} [${issue.rule}] ${issue.message}`);
}
console.log(`skill-lint: ${files.length} skills, ${result.errors.length} errors, ${result.warnings.length} warnings`);
process.exit(result.ok ? 0 : 1);
