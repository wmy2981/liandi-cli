import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { setGlobalEnv } from '../src/config.js';
import { run } from '../src/program.js';
import type { IO } from '../src/runtime.js';
import {
  DEFAULT_SKILL_SOURCE,
  SKILL_NAME,
  buildSkillCommand,
  quoteWindowsArg,
  runSkillCommand,
  type SkillRunner,
} from '../src/skill.js';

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

describe('buildSkillCommand', () => {
  it('builds global install, uninstall, update, list and find commands for npx skills', () => {
    const install = buildSkillCommand({ action: 'install', yes: true });
    expect(install).toMatchObject({
      action: 'install',
      command: 'npx',
      skill: SKILL_NAME,
      scope: 'global',
      source: DEFAULT_SKILL_SOURCE,
      args: ['--yes', 'skills', 'add', DEFAULT_SKILL_SOURCE, '--skill', SKILL_NAME, '--global', '--yes'],
    });
    expect(install.display).toBe('npx --yes skills add wmy2981/liandi-cli --skill liandi --global --yes');

    const customInstall = buildSkillCommand({
      action: 'install',
      source: './local skill',
      agents: ['claude-code', 'cursor'],
      copy: true,
      yes: true,
      json: true,
    });
    expect(customInstall.args).toEqual([
      '--yes', 'skills', 'add', './local skill', '--skill', SKILL_NAME, '--global',
      '--agent', 'claude-code', 'cursor', '--copy', '--yes', '--json',
    ]);

    expect(buildSkillCommand({ action: 'uninstall', agents: ['codex'], yes: true }).args).toEqual([
      '--yes', 'skills', 'remove', SKILL_NAME, '--global', '--agent', 'codex', '--yes',
    ]);

    expect(buildSkillCommand({ action: 'update', yes: true }).args).toEqual([
      '--yes', 'skills', 'update', SKILL_NAME, '--global', '--yes',
    ]);

    expect(buildSkillCommand({ action: 'list', agents: ['claude-code'], json: true }).args).toEqual([
      '--yes', 'skills', 'list', '--global', '--agent', 'claude-code', '--json',
    ]);

    expect(buildSkillCommand({ action: 'find', query: 'ld246', owner: 'wmy2981' }).args).toEqual([
      '--yes', 'skills', 'find', 'ld246', '--owner', 'wmy2981',
    ]);
  });

  it('uses LIANDI_SKILL_SOURCE from env when --source is omitted and rejects control or shell characters', () => {
    const spec = buildSkillCommand({ action: 'install', env: { LIANDI_SKILL_SOURCE: 'custom/repo' } });
    expect(spec.source).toBe('custom/repo');
    expect(() => buildSkillCommand({ action: 'install', source: 'bad\nrepo' })).toThrow('invalid control characters');
    expect(() => buildSkillCommand({ action: 'install', source: 'foo"&calc.exe' })).toThrow('disallowed shell characters');
    expect(() => buildSkillCommand({ action: 'find', query: '%COMSPEC%' })).toThrow('disallowed shell characters');
    expect(() => buildSkillCommand({ action: 'install', agents: ['  '] })).toThrow('cannot be empty');

    expect(quoteWindowsArg('simple')).toBe('simple');
    expect(quoteWindowsArg('C:\\path with space\\')).toBe('"C:\\path with space\\\\"');
    expect(() => quoteWindowsArg('bad"arg')).toThrow('disallowed shell characters');
    expect(() => quoteWindowsArg('%TEMP%')).toThrow('disallowed shell characters');
  });
});

describe('runSkillCommand', () => {
  it('parses JSON output when requested and surfaces nonzero exit codes as SKILL_ERROR', async () => {
    const okRunner: SkillRunner = async () => ({ exitCode: 0, stdout: '{"installed":["liandi"]}', stderr: '' });
    const result = await runSkillCommand({ action: 'install', yes: true, json: true, runner: okRunner });
    expect(result.output).toEqual({ installed: ['liandi'] });

    const failRunner: SkillRunner = async () => ({ exitCode: 1, stdout: '', stderr: 'network down' });
    await expect(runSkillCommand({ action: 'update', yes: true, runner: failRunner })).rejects.toMatchObject({
      code: 'SKILL_ERROR',
      exitCode: 1,
      details: { exitCode: 1, stderr: 'network down' },
    });
  });
});

describe('CLI skill commands', () => {
  it('previews install, uninstall and update without invoking npx skills', async () => {
    const runner = vi.fn<SkillRunner>(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    for (const [args, expectedCmd, expectedSub] of [
      [['skill', 'install', '--source', 'wmy2981/liandi-cli', '-a', 'claude-code', '--copy', '-d', '-j'], 'skill.install', 'add'],
      [['skill', 'uninstall', '-a', 'claude-code', '-d', '-j'], 'skill.uninstall', 'remove'],
      [['skill', 'update', '-d', '-j'], 'skill.update', 'update'],
    ] as const) {
      const io = testIO('y');
      expect(await run([...args], { io, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
      const payload = JSON.parse(io.out);
      expect(payload.status).toBe('dry-run');
      expect(payload.command).toBe(expectedCmd);
      expect(payload.data.args).toContain(expectedSub);
      expect(payload.data.args).toContain('--global');
    }
    expect(runner).not.toHaveBeenCalled();
  });

  it('requires confirmation in non-interactive mode and supports interactive confirm/cancel', async () => {
    const runner = vi.fn<SkillRunner>(async () => ({ exitCode: 0, stdout: '{"ok":true}', stderr: '' }));
    const nonInteractive = testIO('n', false);
    expect(await run(['skill', 'install', '-j'], { io: nonInteractive, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(2);
    expect(JSON.parse(nonInteractive.err).error.code).toBe('CONFIRMATION_REQUIRED');
    expect(runner).not.toHaveBeenCalled();

    const cancelled = testIO('n', true);
    expect(await run(['skill', 'uninstall', '--no-color'], { io: cancelled, env: { LIANDI_LANG: 'zh-CN' }, skillRunner: runner })).toBe(0);
    expect(cancelled.confirmMock).toHaveBeenCalledTimes(1);
    expect(cancelled.out).toContain('已取消');
    expect(runner).not.toHaveBeenCalled();

    const confirmed = testIO('y', true);
    expect(await run(['skill', 'update', '-j'], { io: confirmed, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(JSON.parse(confirmed.out)).toMatchObject({
      ok: true,
      status: 'success',
      command: 'skill.update',
      data: { action: 'update', scope: 'global', skill: 'liandi' },
    });
  });

  it('supports aliases add/remove/rm/upgrade/ls and read-only list/find', async () => {
    const calls: string[][] = [];
    const runner: SkillRunner = async spec => {
      calls.push(spec.args);
      return { exitCode: 0, stdout: '[{"name":"liandi"}]', stderr: '' };
    };
    const io = testIO('y');
    expect(await run(['skill', 'add', '-y', '-j'], { io, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
    expect(JSON.parse(io.out).command).toBe('skill.install');

    io.out = '';
    expect(await run(['skill', 'rm', '-y', '-j'], { io, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
    expect(JSON.parse(io.out).command).toBe('skill.uninstall');

    io.out = '';
    expect(await run(['skill', 'ls', '-a', 'codex', '-j'], { io, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
    expect(JSON.parse(io.out)).toMatchObject({ command: 'skill.list', data: { output: [{ name: 'liandi' }] } });

    io.out = '';
    expect(await run(['skill', 'find', 'liandi', '--owner', 'wmy2981', '--no-color'], { io, env: { LIANDI_LANG: 'en' }, skillRunner: runner })).toBe(0);
    expect(calls[0]).toContain('add');
    expect(calls[1]).toContain('remove');
    expect(calls[2]).toEqual(['--yes', 'skills', 'list', '--global', '--agent', 'codex', '--json']);
    expect(calls[3]).toEqual(['--yes', 'skills', 'find', 'liandi', '--owner', 'wmy2981']);
  });

  it('rejects --dry-run and --yes on read-only skill list/find', async () => {
    const io = testIO('y');
    expect(await run(['skill', 'list', '-d', '-j'], { io, env: { LIANDI_LANG: 'en' } })).toBe(2);
    expect(JSON.parse(io.err).error.code).toBe('INVALID_INPUT');
    io.err = '';
    expect(await run(['skill', 'find', 'liandi', '-y', '-j'], { io, env: { LIANDI_LANG: 'en' } })).toBe(2);
    expect(JSON.parse(io.err).error.code).toBe('INVALID_INPUT');
  });

  it('does not leak .env secrets to npx skills while honoring LIANDI_SKILL_SOURCE', async () => {
    const home = mkdtempSync(join(tmpdir(), 'liandi-skill-env-'));
    const env = { APPDATA: home, XDG_CONFIG_HOME: home, HOME: home, LIANDI_LANG: 'en' };
    setGlobalEnv(
      [
        { key: 'LIANDI_TOKEN', value: 'super-secret-token' },
        { key: 'LIANDI_SKILL_SOURCE', value: 'custom/liandi-skills' },
      ],
      { env, home },
    );

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    let capturedArgs: string[] | undefined;
    const runner: SkillRunner = async spec => {
      capturedEnv = spec.env;
      capturedArgs = spec.args;
      return { exitCode: 0, stdout: '{}', stderr: '' };
    };
    const io = testIO('y');
    expect(await run(['skill', 'install', '-y', '-j'], { io, env, skillRunner: runner })).toBe(0);
    expect(capturedArgs).toContain('custom/liandi-skills');
    expect(capturedEnv?.LIANDI_TOKEN).toBeUndefined();
  });
});
