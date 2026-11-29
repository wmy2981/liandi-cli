import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { LiandiError } from './errors.js';

export const DEFAULT_SKILL_SOURCE = 'wmy2981/liandi-cli';
export const SKILL_NAME = 'liandi';

export type SkillAction = 'install' | 'uninstall' | 'update' | 'list' | 'find';

export interface SkillCommandSpec {
  action: SkillAction;
  command: string;
  args: string[];
  display: string;
  skill: string;
  scope: 'global';
  source?: string;
  agents?: string[];
  copy?: boolean;
  query?: string;
  owner?: string;
}

export interface SkillRunnerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SkillRunner = (spec: {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  inheritStdio: boolean;
}) => Promise<SkillRunnerResult>;

export interface SkillRunOptions {
  action: SkillAction;
  source?: string;
  agents?: string[];
  copy?: boolean;
  query?: string;
  owner?: string;
  yes?: boolean;
  json?: boolean;
  env?: NodeJS.ProcessEnv;
  inheritStdio?: boolean;
  runner?: SkillRunner;
}

export interface SkillExecutionResult {
  action: SkillAction;
  command: string;
  args: string[];
  display: string;
  scope: 'global';
  skill: string;
  source?: string;
  output?: unknown;
}

function assertSafeArg(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new LiandiError(`${label} cannot be empty`, 'INVALID_INPUT', 2);
  if (/[\0\r\n]/u.test(trimmed)) {
    throw new LiandiError(`${label} contains invalid control characters`, 'INVALID_INPUT', 2);
  }
  if (/["%&|<>^!]/u.test(trimmed)) {
    throw new LiandiError(`${label} contains disallowed shell characters`, 'INVALID_INPUT', 2);
  }
  return trimmed;
}

function normalizeAgents(agents?: string[]): string[] | undefined {
  if (!agents || agents.length === 0) return undefined;
  const normalized = agents.map(item => assertSafeArg(item, 'Agent'));
  return normalized.length > 0 ? normalized : undefined;
}

function quoteForDisplay(value: string): string {
  return value === '' || /[\s'"\\$`]/u.test(value) ? JSON.stringify(value) : value;
}

export function quoteWindowsArg(value: string): string {
  if (/[\0\r\n"%!]/u.test(value)) {
    throw new LiandiError('Argument contains disallowed shell characters', 'INVALID_INPUT', 2);
  }
  if (value === '' || /[\s&|<>^()]/u.test(value)) {
    return `"${value.replace(/(\\+)$/u, '$1$1')}"`;
  }
  return value;
}

export function buildSkillCommand(options: SkillRunOptions): SkillCommandSpec {
  const agents = normalizeAgents(options.agents);
  const args = ['--yes', 'skills'];
  let source: string | undefined;
  let query: string | undefined;
  let owner: string | undefined;

  switch (options.action) {
    case 'install': {
      source = assertSafeArg(
        options.source?.trim() || options.env?.LIANDI_SKILL_SOURCE?.trim() || DEFAULT_SKILL_SOURCE,
        'Skill source',
      );
      args.push('add', source, '--skill', SKILL_NAME, '--global');
      if (agents) args.push('--agent', ...agents);
      if (options.copy) args.push('--copy');
      if (options.yes) args.push('--yes');
      if (options.json) args.push('--json');
      break;
    }
    case 'uninstall': {
      args.push('remove', SKILL_NAME, '--global');
      if (agents) args.push('--agent', ...agents);
      if (options.yes) args.push('--yes');
      break;
    }
    case 'update': {
      args.push('update', SKILL_NAME, '--global');
      if (options.yes) args.push('--yes');
      break;
    }
    case 'list': {
      args.push('list', '--global');
      if (agents) args.push('--agent', ...agents);
      if (options.json) args.push('--json');
      break;
    }
    case 'find': {
      args.push('find');
      if (options.query?.trim()) {
        query = assertSafeArg(options.query, 'Search query');
        args.push(query);
      }
      if (options.owner?.trim()) {
        owner = assertSafeArg(options.owner, 'Owner');
        args.push('--owner', owner);
      }
      break;
    }
  }

  return {
    action: options.action,
    command: 'npx',
    args,
    display: `npx ${args.map(quoteForDisplay).join(' ')}`,
    skill: SKILL_NAME,
    scope: 'global',
    ...(source !== undefined ? { source } : {}),
    ...(agents !== undefined ? { agents } : {}),
    ...(options.copy ? { copy: true } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(owner !== undefined ? { owner } : {}),
  };
}

export const defaultSkillRunner: SkillRunner = ({ command, args, env, inheritStdio }) =>
  new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const stdio: StdioOptions = inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'];
    const child: ChildProcess = isWin
      ? spawn([`${command}.cmd`, ...args].map(quoteWindowsArg).join(' '), {
          env,
          shell: true,
          stdio,
        })
      : spawn(command, args, {
          env,
          stdio,
        });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString(); });

    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(new LiandiError(
          'npx is required to manage skills. Install Node.js/npm and ensure npx is on PATH',
          'SKILL_ERROR',
          1,
        ));
        return;
      }
      reject(new LiandiError(`Cannot run npx skills: ${error.message}`, 'SKILL_ERROR', 1));
    });

    child.on('close', code => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });

function parseSkillOutput(stdout: string, json?: boolean): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  if (json) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export async function runSkillCommand(options: SkillRunOptions): Promise<SkillExecutionResult> {
  const spec = buildSkillCommand(options);
  const runner = options.runner ?? defaultSkillRunner;
  const result = await runner({
    command: spec.command,
    args: spec.args,
    env: options.env ?? process.env,
    inheritStdio: Boolean(options.inheritStdio),
  });

  if (result.exitCode !== 0) {
    throw new LiandiError(
      `npx skills ${options.action} failed (exit ${result.exitCode})`,
      'SKILL_ERROR',
      1,
      {
        command: spec.display,
        exitCode: result.exitCode,
        ...(result.stderr.trim() ? { stderr: result.stderr.trim() } : {}),
      },
    );
  }

  const output = parseSkillOutput(result.stdout, options.json);
  return {
    action: spec.action,
    command: spec.command,
    args: spec.args,
    display: spec.display,
    scope: spec.scope,
    skill: spec.skill,
    ...(spec.source !== undefined ? { source: spec.source } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}
