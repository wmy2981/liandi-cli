#!/usr/bin/env node
/**
 * Packaging smoke test: build the tarball, install it the way npm users will,
 * and run the installed binary. This catches files missing from `files`, a
 * broken `bin` entry, or assumptions about the current working directory.
 *
 *   node scripts/pack-check.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const work = mkdtempSync(join(tmpdir(), 'liandi-pack-'));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// Windows exposes npm as a .cmd shim, which Node refuses to spawn without a shell.
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const quote = value => (/[\s"]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
const run = (command, args, options = {}) => {
  const base = { stdio: 'pipe', encoding: 'utf8', ...options };
  if (command === npm && process.platform === 'win32') {
    return execFileSync([command, ...args].map(quote).join(' '), { ...base, shell: true });
  }
  return execFileSync(command, args, base);
};

console.log('1. building');
run(npm, ['run', 'build'], { cwd: root });

console.log('2. packing');
const packOutput = run(npm, ['pack', '--pack-destination', work], { cwd: root });
const tarball = join(work, packOutput.trim().split('\n').at(-1));
if (!existsSync(tarball)) throw new Error(`tarball not created: ${tarball}`);

const entries = run('tar', ['-tzf', tarball]).split('\n').map(entry => entry.trim()).filter(Boolean);
for (const required of [
  'package/dist/cli.js',
  'package/dist/skills/liandi/SKILL.md',
  'package/dist/skills/liandi/references/commands.md',
  'package/README.md',
  'package/README.zh-TW.md',
  'package/README.en.md',
  'package/docs/zh-CN/publishing.md',
  'package/docs/zh-TW/publishing.md',
  'package/package.json',
]) {
  if (!entries.includes(required)) throw new Error(`tarball is missing ${required}`);
}
if (entries.some(entry => entry.startsWith('package/src/'))) throw new Error('tarball should not ship TypeScript sources');
if (entries.some(entry => entry.includes('node_modules'))) throw new Error('tarball should not ship node_modules');

console.log('3. installing into an isolated prefix');
const prefix = join(work, 'prefix');
run(npm, ['install', '--prefix', prefix, '--no-audit', '--no-fund', tarball], { cwd: work });
const installed = join(prefix, 'node_modules', 'liandi', 'dist', 'cli.js');
if (!existsSync(installed)) throw new Error('installed CLI is missing');

console.log('4. running the installed CLI');
const version = run(process.execPath, [installed, '--version'], { cwd: work }).trim();
if (version !== pkg.version) throw new Error(`version output ${version} != package.json ${pkg.version}`);
const help = run(process.execPath, [installed, '--help'], { cwd: work });
for (const group of ['article', 'comment', 'user', 'notice', 'time', 'skill', 'config']) {
  if (!help.includes(group)) throw new Error(`help is missing ${group}`);
}

const env = { ...process.env, LIANDI_TOKEN: 'pack-check', LIANDI_BASE_URL: 'http://127.0.0.1:1' };
const preview = JSON.parse(run(process.execPath, [installed, 'article', 'post', '--title', 't', '--tags', 'a', '-c', 'x', '-d', '-j'], { cwd: work, env }));
if (preview.status !== 'dry-run') throw new Error('dry run did not preview');
if (!preview.data.url.endsWith('/api/v2/article')) throw new Error(`unexpected url ${preview.data.url}`);

for (const args of [['skill', 'install', '-d', '-j'], ['skill', 'uninstall', '-d', '-j'], ['skill', 'update', '-d', '-j']]) {
  const skillPreview = JSON.parse(run(process.execPath, [installed, ...args], { cwd: work, env }));
  if (skillPreview.status !== 'dry-run' || skillPreview.data?.command !== 'npx' || !skillPreview.data?.args?.includes('skills')) {
    throw new Error(`unexpected skill dry-run preview for ${args.join(' ')}`);
  }
}

const home = join(work, 'home');
const cfgEnv = { ...env, APPDATA: home, XDG_CONFIG_HOME: home, HOME: home, USERPROFILE: home };
const cfgSet = JSON.parse(run(process.execPath, [installed, 'config', 'LIANDI_TOKEN=pack-token', '-j'], { cwd: work, env: cfgEnv }));
if (cfgSet.status !== 'success' || !cfgSet.data?.added?.includes('LIANDI_TOKEN')) throw new Error('config set failed');
const cfgList = JSON.parse(run(process.execPath, [installed, 'config', 'list', '-j'], { cwd: work, env: cfgEnv }));
if (!cfgList.data?.entries?.some(item => item.key === 'LIANDI_TOKEN' && item.value === '[REDACTED]')) throw new Error('config list failed');

const binDir = join(prefix, 'node_modules', '.bin');
console.log(`5. ok — tarball ${tarball.split('/').pop()}, bin dir ${readdirSync(binDir).join(', ')}`);
