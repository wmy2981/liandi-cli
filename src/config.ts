import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { LiandiError } from './errors.js';

export interface Environment {
  [key: string]: string | undefined;
}

export type TokenSource = 'flag' | 'environment' | 'local' | 'global';

export interface TokenResolution {
  token?: string;
  source?: TokenSource;
}

export interface EnvAssignment {
  key: string;
  value: string;
}

export interface GlobalEnvState {
  path: string;
  exists: boolean;
  values: Environment;
  raw: string;
}

export interface ConfigEntrySummary {
  key: string;
  value: string;
  action: 'add' | 'overwrite';
}

export interface SetGlobalEnvResult {
  path: string;
  added: string[];
  updated: string[];
  entries: ConfigEntrySummary[];
}

export interface UnsetGlobalEnvResult {
  path: string;
  key: string;
  removed: boolean;
}

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ENV_LINE_PATTERN = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u;
const SENSITIVE_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PASSWD|AUTH|COOKIE|PRIVATE_KEY|API_KEY)/iu;

function parseDoubleQuoted(raw: string): string {
  let out = '';
  for (let index = 1; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (ch === '\\') {
      const next = raw[index + 1];
      if (next === undefined) throw new LiandiError('Invalid .env: unterminated double quote', 'CONFIG_ERROR', 2);
      index += 1;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else out += next;
      continue;
    }
    if (ch === '"') {
      const trailing = raw.slice(index + 1).trim();
      if (trailing && !trailing.startsWith('#')) {
        throw new LiandiError('Invalid .env: unexpected characters after closing quote', 'CONFIG_ERROR', 2);
      }
      return out;
    }
    out += ch;
  }
  throw new LiandiError('Invalid .env: unterminated double quote', 'CONFIG_ERROR', 2);
}

/** Deliberately small .env parser: configuration does not need shell evaluation. */
export function parseEnv(text: string): Environment {
  const result: Environment = {};
  // Strip a UTF-8 BOM: Windows editors commonly add one.
  for (const line of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const match = line.match(ENV_LINE_PATTERN);
    if (!match || !match[1]) continue;
    let value = match[2] ?? '';
    if (value.startsWith("'")) {
      const end = value.indexOf("'", 1);
      if (end < 0) throw new LiandiError('Invalid .env: unterminated single quote', 'CONFIG_ERROR', 2);
      const trailing = value.slice(end + 1).trim();
      if (trailing && !trailing.startsWith('#')) {
        throw new LiandiError('Invalid .env: unexpected characters after closing quote', 'CONFIG_ERROR', 2);
      }
      value = value.slice(1, end);
    } else if (value.startsWith('"')) {
      value = parseDoubleQuoted(value);
    } else {
      value = value.replace(/\s+#.*$/u, '').trimEnd();
    }
    result[match[1]] = value;
  }
  return result;
}

function readEnv(path: string, label: string): Environment {
  try {
    return parseEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    if (error instanceof LiandiError) throw error;
    throw new LiandiError(`Cannot read ${label} configuration`, 'CONFIG_ERROR', 2);
  }
}

/** Per-user config directory: %APPDATA% on Windows, XDG elsewhere. */
export function configHome(env: Environment, platform = process.platform, home = homedir()): string {
  if (platform === 'win32' && env.APPDATA) return env.APPDATA;
  return env.XDG_CONFIG_HOME || join(home, '.config');
}

export function globalEnvPath(env: Environment = process.env, platform = process.platform, home = homedir()): string {
  return join(configHome(env, platform, home), 'liandi', '.env');
}

/** Merge process env > local ./.env > global .env for non-empty values. */
export function loadConfigEnv(
  env: Environment = process.env,
  cwd = process.cwd(),
  home = configHome(env),
): Environment {
  const merged: Environment = { ...env };
  const local = readEnv(join(cwd, '.env'), 'local');
  const global = readEnv(join(home, 'liandi', '.env'), 'global');
  for (const source of [local, global]) {
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined && value.trim() !== '' && !merged[key]?.trim()) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function maskEnvValue(key: string, value: string): string {
  return isSensitiveKey(key) && value !== '' ? '[REDACTED]' : value;
}

export function validateEnvKey(key: string): string {
  const trimmed = key.trim();
  if (!ENV_KEY_PATTERN.test(trimmed)) {
    throw new LiandiError(`Invalid variable name: ${key}`, 'INVALID_INPUT', 2);
  }
  return trimmed;
}

export function parseAssignment(raw: string): EnvAssignment {
  const separator = raw.indexOf('=');
  if (separator <= 0) {
    throw new LiandiError('Invalid config entry. Use KEY=VALUE with a valid variable name', 'INVALID_INPUT', 2);
  }
  const key = raw.slice(0, separator).trim();
  if (!ENV_KEY_PATTERN.test(key)) {
    throw new LiandiError('Invalid config entry. Use KEY=VALUE with a valid variable name', 'INVALID_INPUT', 2);
  }
  const value = raw.slice(separator + 1);
  if (value.includes('\0')) {
    throw new LiandiError('Invalid config entry. Value contains a NUL byte', 'INVALID_INPUT', 2);
  }
  return { key, value };
}

export function formatEnvValue(value: string): string {
  if (value === '') return '';
  if (/^[^\s#'"\\\0\r\n\t]+$/u.test(value)) return value;
  return `"${value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r', '\\r')
    .replaceAll('\n', '\\n')
    .replaceAll('\t', '\\t')}"`;
}

export function readGlobalEnv(
  env: Environment = process.env,
  platform = process.platform,
  home = homedir(),
): GlobalEnvState {
  const path = globalEnvPath(env, platform, home);
  try {
    const raw = readFileSync(path, 'utf8');
    return { path, exists: true, values: parseEnv(raw), raw };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { path, exists: false, values: {}, raw: '' };
    }
    if (error instanceof LiandiError) throw error;
    throw new LiandiError('Cannot read global configuration', 'CONFIG_ERROR', 2);
  }
}

export function upsertEnvContent(raw: string, entries: readonly EnvAssignment[]): string {
  const body = raw.replace(/^\uFEFF/u, '');
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body === '' ? [] : body.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const updates = new Map<string, string>();
  for (const entry of entries) updates.set(entry.key, entry.value);

  const seen = new Set<string>();
  const nextLines: string[] = [];
  for (const line of lines) {
    const match = line.match(ENV_LINE_PATTERN);
    const key = match?.[1];
    if (key && updates.has(key)) {
      if (seen.has(key)) continue;
      seen.add(key);
      nextLines.push(`${key}=${formatEnvValue(updates.get(key)!)}`);
    } else {
      nextLines.push(line);
    }
  }
  for (const [key, value] of updates.entries()) {
    if (!seen.has(key)) nextLines.push(`${key}=${formatEnvValue(value)}`);
  }
  return nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : '';
}

function removeEnvKeyContent(raw: string, key: string): string {
  const body = raw.replace(/^\uFEFF/u, '');
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body === '' ? [] : body.split(/\r?\n/u);
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const nextLines = lines.filter(line => {
    const match = line.match(ENV_LINE_PATTERN);
    return match?.[1] !== key;
  });
  return nextLines.length > 0 ? `${nextLines.join(eol)}${eol}` : '';
}

function writeFileAtomically(filePath: string, content: string): void {
  const dir = dirname(filePath);
  const temporary = join(dir, `.env.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, filePath);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* ignore cleanup errors */ }
    const reason = error instanceof Error ? error.message : String(error);
    throw new LiandiError(`Cannot write global configuration: ${reason}`, 'CONFIG_ERROR', 2);
  }
}

export function setGlobalEnv(
  entries: readonly EnvAssignment[],
  options: { env?: Environment; platform?: NodeJS.Platform; home?: string } = {},
): SetGlobalEnvResult {
  const current = readGlobalEnv(options.env, options.platform, options.home);
  const deduplicated = new Map<string, string>();
  for (const entry of entries) deduplicated.set(entry.key, entry.value);
  const uniqueEntries = [...deduplicated.entries()].map(([key, value]) => ({ key, value }));

  const added: string[] = [];
  const updated: string[] = [];
  const summaryEntries: ConfigEntrySummary[] = [];
  for (const entry of uniqueEntries) {
    const existed = Object.prototype.hasOwnProperty.call(current.values, entry.key);
    if (existed) updated.push(entry.key);
    else added.push(entry.key);
    summaryEntries.push({
      key: entry.key,
      value: maskEnvValue(entry.key, entry.value),
      action: existed ? 'overwrite' : 'add',
    });
  }

  const nextContent = upsertEnvContent(current.raw, uniqueEntries);
  writeFileAtomically(current.path, nextContent);

  return {
    path: current.path,
    added,
    updated,
    entries: summaryEntries,
  };
}

export function unsetGlobalEnv(
  key: string,
  options: { env?: Environment; platform?: NodeJS.Platform; home?: string } = {},
): UnsetGlobalEnvResult {
  const validKey = validateEnvKey(key);
  const current = readGlobalEnv(options.env, options.platform, options.home);
  if (!current.exists || !Object.prototype.hasOwnProperty.call(current.values, validKey)) {
    return { path: current.path, key: validKey, removed: false };
  }
  const nextContent = removeEnvKeyContent(current.raw, validKey);
  writeFileAtomically(current.path, nextContent);
  return { path: current.path, key: validKey, removed: true };
}

export function resolveToken(
  flag: string | undefined,
  env: Environment,
  cwd = process.cwd(),
  home = configHome(env),
): TokenResolution {
  if (flag?.trim()) return { token: flag.trim(), source: 'flag' };
  if (env.LIANDI_TOKEN?.trim()) return { token: env.LIANDI_TOKEN.trim(), source: 'environment' };
  const local = readEnv(join(cwd, '.env'), 'local').LIANDI_TOKEN?.trim();
  if (local) return { token: local, source: 'local' };
  const global = readEnv(join(home, 'liandi', '.env'), 'global').LIANDI_TOKEN?.trim();
  if (global) return { token: global, source: 'global' };
  return {};
}

export function baseUrl(env: Environment, flag?: string): string {
  const value = flag || env.LIANDI_BASE_URL || 'https://ld246.com';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new LiandiError('Base URL must be an absolute HTTP(S) URL', 'CONFIG_ERROR', 2);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new LiandiError('Base URL must use HTTP or HTTPS', 'CONFIG_ERROR', 2);
  }
  return url.href.replace(/\/$/u, '');
}
