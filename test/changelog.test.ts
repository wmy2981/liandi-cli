import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/extract-changelog.mjs', import.meta.url));
const currentVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

function runExtract(args: string[]) {
  return execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });
}

describe('extract-changelog script', () => {
  it('validates and extracts existing versions from CHANGELOG.md', () => {
    expect(runExtract(['--check'])).toContain(`changelog ok: v${currentVersion}`);

    const v040 = runExtract(['v0.4.0']);
    expect(v040).toContain('Delegate global skill management to `npx skills`');
    expect(v040).not.toContain('## v0.3.0');

    const v030 = runExtract(['0.3.0']);
    expect(v030).toContain('Internationalization (i18n)');
    expect(v030).not.toContain('## v0.2.0');

    const v010 = runExtract(['v0.1.0']);
    expect(v010).toContain('Initial release.');
  });

  it('writes extracted notes with --out and supports BOM/CRLF and bracketed headings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liandi-changelog-'));
    const fixture = join(dir, 'CHANGELOG.md');
    const out = join(dir, 'nested', 'notes.md');
    writeFileSync(
      fixture,
      '\uFEFF# Changelog\r\n\r\n## [v1.2.3] - 2026-12-01\r\n\r\nFirst line.\r\n\r\n- Bullet\r\n\r\n## 1.2.2 — 2026-11-30\r\n\r\nOlder.\r\n',
      'utf8',
    );

    const status = runExtract(['1.2.3', '--file', fixture, '--out', out]);
    expect(status).toContain('wrote release notes for v1.2.3');
    expect(readFileSync(out, 'utf8')).toBe('First line.\n\n- Bullet\n');
    expect(runExtract(['1.2.2', '--file', fixture])).toBe('Older.\n');
  });

  it('fails when the version section is missing or empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liandi-changelog-fail-'));
    const fixture = join(dir, 'CHANGELOG.md');
    writeFileSync(fixture, '# Changelog\n\n## v1.0.0\n\n## v0.9.0\n\nHas notes.\n', 'utf8');

    expect(() => runExtract(['v9.9.9', '--file', fixture, '--check'])).toThrow();
    expect(() => runExtract(['v1.0.0', '--file', fixture, '--check'])).toThrow();
  });
});
