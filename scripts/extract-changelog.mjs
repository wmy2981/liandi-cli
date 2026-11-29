#!/usr/bin/env node
/**
 * Extract or validate release notes for a version from CHANGELOG.md.
 *
 *   node scripts/extract-changelog.mjs                  # stdout for package.json version
 *   node scripts/extract-changelog.mjs v0.4.0 --check   # verify non-empty section exists
 *   node scripts/extract-changelog.mjs v0.4.0 --out notes.md
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const fail = message => {
  console.error(`changelog check failed: ${message}`);
  process.exit(1);
};

const args = process.argv.slice(2);
let rawVersion;
let file = fileURLToPath(new URL('CHANGELOG.md', root));
let out;
let checkOnly = false;

for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--check') {
    checkOnly = true;
  } else if (arg === '--file') {
    file = args[++index];
    if (!file) fail('--file requires a path');
  } else if (arg === '--out') {
    out = args[++index];
    if (!out) fail('--out requires a path');
  } else if (arg.startsWith('-')) {
    fail(`unknown option: ${arg}`);
  } else if (rawVersion === undefined) {
    rawVersion = arg;
  } else {
    fail(`unexpected argument: ${arg}`);
  }
}

if (rawVersion === undefined) {
  const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  rawVersion = pkg.version;
}

const version = String(rawVersion).trim().replace(/^v/iu, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
  fail(`version "${rawVersion}" is not semver (expected MAJOR.MINOR.PATCH)`);
}

let content;
try {
  content = readFileSync(file, 'utf8');
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  fail(`cannot read ${file}: ${reason}`);
}

const lines = content.replace(/^\uFEFF/u, '').split(/\r?\n/u);
const headingPattern = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s|$|[-—–])/iu;

let startIndex = -1;
for (let index = 0; index < lines.length; index += 1) {
  const match = lines[index].match(headingPattern);
  if (match && match[1] === version) {
    startIndex = index + 1;
    break;
  }
}

if (startIndex < 0) {
  fail(`missing section for v${version} in ${file}`);
}

const collected = [];
for (let index = startIndex; index < lines.length; index += 1) {
  if (/^##\s+/u.test(lines[index])) break;
  collected.push(lines[index]);
}

while (collected.length > 0 && collected[0].trim() === '') collected.shift();
while (collected.length > 0 && collected[collected.length - 1].trim() === '') collected.pop();

if (collected.length === 0) {
  fail(`section for v${version} in ${file} is empty`);
}

const body = `${collected.join('\n')}\n`;

if (checkOnly) {
  console.log(`changelog ok: v${version} (${collected.length} lines)`);
} else if (out) {
  const target = resolve(out);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body, 'utf8');
  console.log(`wrote release notes for v${version} to ${target}`);
} else {
  process.stdout.write(body);
}
