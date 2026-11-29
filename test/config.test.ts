import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  baseUrl,
  configHome,
  formatEnvValue,
  globalEnvPath,
  loadConfigEnv,
  parseAssignment,
  parseEnv,
  resolveToken,
  setGlobalEnv,
  unsetGlobalEnv,
} from '../src/config.js';
import { run } from '../src/program.js';
import type { IO } from '../src/runtime.js';

function config(local?: string, global?: string) {
  const cwd = mkdtempSync(join(tmpdir(), 'liandi-local-'));
  const home = mkdtempSync(join(tmpdir(), 'liandi-home-'));
  if (local !== undefined) writeFileSync(join(cwd, '.env'), local);
  if (global !== undefined) {
    mkdirSync(join(home, 'liandi'), { recursive: true });
    writeFileSync(join(home, 'liandi', '.env'), global);
  }
  return { cwd, home };
}

function testEnv(homeDir: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    APPDATA: homeDir,
    XDG_CONFIG_HOME: homeDir,
    HOME: homeDir,
    LIANDI_LANG: 'en',
    ...extra,
  };
}

function testIO(confirm = 'y', tty = true): IO & { out: string; err: string; confirmMock: ReturnType<typeof vi.fn> } {
  const confirmMock = vi.fn(async () => confirm);
  const io = {
    out: '',
    err: '',
    stdout: { isTTY: tty, write(text: string) { io.out += text; return true; } },
    stderr: { isTTY: tty, write(text: string) { io.err += text; return true; } },
    stdin: { isTTY: tty },
    confirm: confirmMock,
    confirmMock,
  };
  return io;
}

describe('token resolution', () => {
  it('uses the exact priority and supports .env syntax', () => {
    const { cwd, home } = config('LIANDI_TOKEN=local', 'export LIANDI_TOKEN="global"');
    expect(resolveToken('flag', { LIANDI_TOKEN: 'env' }, cwd, home)).toEqual({ token: 'flag', source: 'flag' });
    expect(resolveToken(undefined, { LIANDI_TOKEN: 'env' }, cwd, home)).toEqual({ token: 'env', source: 'environment' });
    expect(resolveToken(undefined, {}, cwd, home)).toEqual({ token: 'local', source: 'local' });
    expect(resolveToken(undefined, {}, mkdtempSync(join(tmpdir(), 'liandi-empty-')), home)).toEqual({ token: 'global', source: 'global' });
  });

  it('ignores blank values, comments and unrelated variables', () => {
    const { cwd, home } = config('# comment\nLIANDI_TOKEN = local # note\nOTHER=value', 'LIANDI_TOKEN=global');
    expect(resolveToken(undefined, { LIANDI_TOKEN: ' ' }, cwd, home)).toEqual({ token: 'local', source: 'local' });
    expect(parseEnv("A='x#y'\nB=\"z\\n\"\nC=value").A).toBe('x#y');
    expect(parseEnv('QUOTED="a \\"quoted\\" \\\\ path" # comment').QUOTED).toBe('a "quoted" \\ path');
  });

  it('reads .env files saved with a BOM and CRLF line endings', () => {
    const { cwd, home } = config('\uFEFFLIANDI_TOKEN=win-token\r\nOTHER=x\r\n');
    expect(resolveToken(undefined, {}, cwd, home)).toEqual({ token: 'win-token', source: 'local' });
  });

  it('does not fall back when files are absent', () => {
    const { cwd, home } = config();
    expect(resolveToken(undefined, {}, cwd, home)).toEqual({});
  });
});

describe('config directory and env helpers', () => {
  it('uses APPDATA on Windows and XDG elsewhere', () => {
    const norm = (value: string) => value.replace(/\\/gu, '/');
    expect(norm(configHome({ APPDATA: 'C:/Users/me/AppData/Roaming' }, 'win32', '/home/me'))).toBe('C:/Users/me/AppData/Roaming');
    expect(norm(configHome({ XDG_CONFIG_HOME: '/x' }, 'linux', '/home/me'))).toBe('/x');
    expect(configHome({}, 'darwin', '/Users/me')).toBe(join('/Users/me', '.config'));
    expect(norm(configHome({}, 'win32', '/Users/me'))).toBe('/Users/me/.config');
    expect(norm(globalEnvPath({ APPDATA: 'C:/Users/me/AppData/Roaming' }, 'win32', '/home/me'))).toBe('C:/Users/me/AppData/Roaming/liandi/.env');
  });

  it('parses assignments and formats values safely for .env', () => {
    expect(parseAssignment('LIANDI_TOKEN=abc=123')).toEqual({ key: 'LIANDI_TOKEN', value: 'abc=123' });
    expect(parseAssignment('EMPTY=')).toEqual({ key: 'EMPTY', value: '' });
    expect(() => parseAssignment('NO_EQUALS')).toThrow('KEY=VALUE');
    expect(() => parseAssignment('1BAD=val')).toThrow('KEY=VALUE');
    expect(() => parseAssignment('BAD-KEY=val')).toThrow('KEY=VALUE');

    expect(formatEnvValue('')).toBe('');
    expect(formatEnvValue('simple_val')).toBe('simple_val');
    expect(formatEnvValue('hello world')).toBe('"hello world"');
    expect(formatEnvValue('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
  });

  it('loads merged config env in priority order process > local > global', () => {
    const { cwd, home } = config('LIANDI_LANG=zh-CN\nONLY_LOCAL=1\n', 'LIANDI_LANG=zh-TW\nLIANDI_BASE_URL=https://global.example\n');
    const merged = loadConfigEnv({ LIANDI_BASE_URL: 'https://env.example', BLANK: ' ' }, cwd, home);
    expect(merged.LIANDI_BASE_URL).toBe('https://env.example');
    expect(merged.LIANDI_LANG).toBe('zh-CN');
    expect(merged.ONLY_LOCAL).toBe('1');
  });

  it('writes, updates and unsets global .env entries while preserving comments', () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-cfg-write-'));
    const envDir = join(home, 'liandi');
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, '.env'), '# header\r\nEXISTING=old\r\nKEEP=1\r\n');

    const res = setGlobalEnv(
      [
        { key: 'EXISTING', value: 'new value' },
        { key: 'LIANDI_TOKEN', value: 'secret-123' },
      ],
      { env: testEnv(home), home },
    );
    expect(res.added).toEqual(['LIANDI_TOKEN']);
    expect(res.updated).toEqual(['EXISTING']);
    expect(res.entries).toEqual([
      { key: 'EXISTING', value: 'new value', action: 'overwrite' },
      { key: 'LIANDI_TOKEN', value: '[REDACTED]', action: 'add' },
    ]);

    const content = readFileSync(join(envDir, '.env'), 'utf8');
    expect(content).toContain('# header\r\nEXISTING="new value"\r\nKEEP=1\r\nLIANDI_TOKEN=secret-123\r\n');
    expect(parseEnv(content)).toEqual({ EXISTING: 'new value', KEEP: '1', LIANDI_TOKEN: 'secret-123' });

    const removed = unsetGlobalEnv('EXISTING', { env: testEnv(home), home });
    expect(removed.removed).toBe(true);
    expect(parseEnv(readFileSync(join(envDir, '.env'), 'utf8'))).toEqual({ KEEP: '1', LIANDI_TOKEN: 'secret-123' });
    expect(unsetGlobalEnv('MISSING', { env: testEnv(home), home }).removed).toBe(false);
  });
});

describe('base URL', () => {
  it('defaults to the official HTTPS endpoint', () => expect(baseUrl({})).toBe('https://ld246.com'));
  it('supports test/private servers and validates input', () => {
    expect(baseUrl({}, 'http://127.0.0.1:1234/')).toBe('http://127.0.0.1:1234');
    expect(() => baseUrl({}, 'file:///tmp/x')).toThrow('HTTP or HTTPS');
    expect(() => baseUrl({}, 'bad')).toThrow('absolute');
  });
});

describe('CLI config command', () => {
  it('writes new variables directly without prompting and masks secrets', async () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-cli-cfg-'));
    const env = testEnv(home);
    const io = testIO('n', false);

    expect(await run(['config', 'LIANDI_TOKEN=my-secret-token', 'CUSTOM_FOO=bar', '-j'], { io, env })).toBe(0);
    expect(io.confirmMock).not.toHaveBeenCalled();
    expect(io.out).not.toContain('my-secret-token');
    const payload = JSON.parse(io.out);
    expect(payload).toMatchObject({
      ok: true,
      status: 'success',
      command: 'config.set',
      data: {
        added: ['LIANDI_TOKEN', 'CUSTOM_FOO'],
        updated: [],
        entries: [
          { key: 'LIANDI_TOKEN', value: '[REDACTED]', action: 'add' },
          { key: 'CUSTOM_FOO', value: 'bar', action: 'add' },
        ],
      },
    });

    const saved = readFileSync(globalEnvPath(env), 'utf8');
    expect(parseEnv(saved)).toEqual({ LIANDI_TOKEN: 'my-secret-token', CUSTOM_FOO: 'bar' });
  });

  it('asks before overwriting existing variables and respects --yes / --dry-run', async () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-cli-cfg2-'));
    const env = testEnv(home);
    setGlobalEnv([{ key: 'CUSTOM_FOO', value: 'initial' }], { env, home });

    const nonInteractive = testIO('n', false);
    expect(await run(['config', 'CUSTOM_FOO=next', '-j'], { io: nonInteractive, env })).toBe(2);
    expect(JSON.parse(nonInteractive.err).error.code).toBe('CONFIRMATION_REQUIRED');
    expect(parseEnv(readFileSync(globalEnvPath(env), 'utf8')).CUSTOM_FOO).toBe('initial');

    const declined = testIO('n', true);
    expect(await run(['config', 'CUSTOM_FOO=next', '--no-color'], { io: declined, env })).toBe(0);
    expect(declined.confirmMock).toHaveBeenCalledTimes(1);
    expect(declined.out).toContain('Cancelled');
    expect(parseEnv(readFileSync(globalEnvPath(env), 'utf8')).CUSTOM_FOO).toBe('initial');

    const confirmed = testIO('y', true);
    expect(await run(['config', 'CUSTOM_FOO=next', '--no-color'], { io: confirmed, env })).toBe(0);
    expect(confirmed.confirmMock).toHaveBeenCalledTimes(1);
    expect(parseEnv(readFileSync(globalEnvPath(env), 'utf8')).CUSTOM_FOO).toBe('next');

    const forced = testIO('n', false);
    expect(await run(['config', 'CUSTOM_FOO=forced', '-y', '-j'], { io: forced, env })).toBe(0);
    expect(parseEnv(readFileSync(globalEnvPath(env), 'utf8')).CUSTOM_FOO).toBe('forced');

    const dry = testIO('n', false);
    expect(await run(['config', 'CUSTOM_FOO=dry', '-d', '-j'], { io: dry, env })).toBe(0);
    expect(JSON.parse(dry.out)).toMatchObject({ status: 'dry-run', command: 'config.set' });
    expect(parseEnv(readFileSync(globalEnvPath(env), 'utf8')).CUSTOM_FOO).toBe('forced');
  });

  it('supports list, get, unset, path and applies saved LIANDI_LANG/LIANDI_BASE_URL', async () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-cli-cfg3-'));
    const env = testEnv(home);
    delete env.LIANDI_LANG;

    const io = testIO('y', true);
    expect(await run(['config', 'LIANDI_TOKEN=tok-123', 'LIANDI_LANG=zh-TW', 'LIANDI_BASE_URL=http://127.0.0.1:4321', '-j'], { io, env })).toBe(0);

    io.out = '';
    expect(await run(['config', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out)).toMatchObject({
      command: 'config.list',
      data: {
        exists: true,
        entries: [
          { key: 'LIANDI_TOKEN', value: '[REDACTED]' },
          { key: 'LIANDI_LANG', value: 'zh-TW' },
          { key: 'LIANDI_BASE_URL', value: 'http://127.0.0.1:4321' },
        ],
      },
    });

    io.out = '';
    expect(await run(['config', 'get', 'LIANDI_TOKEN', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out).data).toMatchObject({ key: 'LIANDI_TOKEN', found: true, value: '[REDACTED]' });

    io.out = '';
    expect(await run(['config', 'get', 'LIANDI_TOKEN', '--reveal', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out).data).toMatchObject({ key: 'LIANDI_TOKEN', found: true, value: 'tok-123' });

    io.out = '';
    expect(await run(['config', 'path', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out).data.path).toBe(globalEnvPath(env));

    // Saved LIANDI_LANG and LIANDI_BASE_URL should be picked up by subsequent CLI calls.
    io.out = '';
    expect(await run(['article', 'post', '--title', 't', '--tags', 'a', '-c', 'x', '-d', '--no-color'], { io, env })).toBe(0);
    expect(io.out).toContain('預覽模式：未傳送請求。');
    expect(io.out).toContain('http://127.0.0.1:4321/api/v2/article');

    io.out = '';
    expect(await run(['config', 'unset', 'LIANDI_LANG', '-y', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out).data).toMatchObject({ key: 'LIANDI_LANG', removed: true });
  });

  it('keeps --help, --version and config path working when global .env is malformed and localizes dry-run labels', async () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-cli-cfg-bad-'));
    const env = testEnv(home, { LIANDI_LANG: 'zh-CN' });
    mkdirSync(join(home, 'liandi'), { recursive: true });
    writeFileSync(join(home, 'liandi', '.env'), 'BROKEN="unterminated\n');

    const io = testIO('y', false);
    expect(await run(['--help'], { io, env })).toBe(0);
    expect(io.out).toContain('config');

    io.out = '';
    expect(await run(['config', 'path', '-j'], { io, env })).toBe(0);
    expect(JSON.parse(io.out).data.path).toBe(globalEnvPath(env));

    io.err = '';
    expect(await run(['config', 'list', '-j'], { io, env })).toBe(2);
    expect(JSON.parse(io.err).error.code).toBe('CONFIG_ERROR');

    // Fix the .env file and verify localized dry-run labels
    writeFileSync(join(home, 'liandi', '.env'), 'EXISTING=1\n');
    io.out = '';
    expect(await run(['config', 'EXISTING=2', 'FRESH=3', '-d', '--no-color'], { io, env })).toBe(0);
    expect(io.out).toContain('覆盖: EXISTING=2');
    expect(io.out).toContain('新增: FRESH=3');

    io.out = '';
    expect(await run(['config', 'unset', 'EXISTING', '-d', '--no-color'], { io, env })).toBe(0);
    expect(io.out).toContain('删除: EXISTING');
  });
});
