import { spawn } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';

import { WorkspaceError } from './errors.js';

/**
 * Error raised when Git cannot complete a command.
 *
 * The original argv and captured streams are intentionally retained so a
 * caller can record useful provenance without having to parse an error string.
 */
export class GitError extends WorkspaceError {
  [key: string]: any;
  constructor(message, { args = [], cwd, stdout = '', stderr = '', code, signal, cause } : any = {}) {
    super(message, { cause });
    this.name = 'GitError';
    this.args = [...args];
    this.cwd = cwd;
    this.stdout = stdout;
    this.stderr = stderr;
    this.code = code;
    this.signal = signal;
  }
}

function assertArgs(args) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('Git arguments must be an array of strings');
  }
}

function displayArg(arg) {
  return /^[a-zA-Z0-9_./:@%+=,-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

/**
 * Invoke Git without a shell. No argument is interpreted as shell syntax.
 * Resolves with stdout/stderr on success and throws GitError on failure.
 */
export function runGit(args, { cwd, env, input, encoding = 'utf8' } : any = {}) {
  assertArgs(args);
  if (cwd !== undefined && typeof cwd !== 'string') throw new TypeError('Git cwd must be a string');

  return new Promise<any>((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding(encoding);
    child.stderr.setEncoding(encoding);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (cause) => {
      reject(new GitError(`Unable to start git: ${cause.message}`, { args, cwd, stdout, stderr, cause }));
    });
    child.once('close', (code, signal) => {
      if (code === 0) {
        resolve({ stdout, stderr, code, signal });
      } else {
        const command = ['git', ...args].map(displayArg).join(' ');
        const detail = stderr.trim() || stdout.trim() || `exit code ${code ?? signal}`;
        reject(new GitError(`${command} failed: ${detail}`, { args, cwd, stdout, stderr, code, signal }));
      }
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export const git = runGit;

export async function assertGitRepository(repoPath) {
  if (typeof repoPath !== 'string' || repoPath.length === 0) {
    throw new WorkspaceError('Repository path is required');
  }
  try {
    await access(repoPath);
    const result = await runGit(['rev-parse', '--show-toplevel'], { cwd: repoPath });
    return path.resolve(result.stdout.trim());
  } catch (cause) {
    if (cause instanceof WorkspaceError) throw cause;
    throw new WorkspaceError(`Not a Git repository: ${repoPath}`, { cause });
  }
}

export async function repositoryRoot(repoPath) {
  return assertGitRepository(repoPath);
}

/**
 * Read a repository's configured remote URL without invoking a shell.
 *
 * A repository may legitimately have no origin (for example a freshly
 * initialized local checkout), so the missing-remote case is represented by
 * `null` rather than an exception.  The remote name is configurable to make
 * this useful for repositories whose canonical remote is not named origin.
 */
export async function remoteUrl(repoPath, remote = 'origin') {
  const root = await assertGitRepository(repoPath);
  if (typeof remote !== 'string' || remote.length === 0 || !/^[A-Za-z0-9._-]+$/.test(remote)) {
    throw new TypeError('Git remote name must be a non-empty string');
  }
  try {
    const { stdout } = await runGit(['config', '--local', '--get', `remote.${remote}.url`], { cwd: root });
    const value = stdout.trim();
    return value || null;
  } catch (error) {
    // `git config --get` uses exit code 1 when the key is absent.  Do not
    // confuse that normal state with an inability to inspect the repository.
    if (error instanceof GitError && error.code === 1) return null;
    throw error;
  }
}

export const getRemoteUrl = remoteUrl;
export const originUrl = remoteUrl;

export async function currentBranch(repoPath) {
  return branchAtRoot(await assertGitRepository(repoPath));
}

async function branchAtRoot(root) {
  try {
    const { stdout } = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: root });
    return stdout.trim() || null;
  } catch (error) {
    // A detached HEAD is a valid snapshot, but has no branch name.
    if (error instanceof GitError && error.code === 1) return null;
    throw error;
  }
}

export const getCurrentBranch = currentBranch;

export async function headCommit(repoPath) {
  return headAtRoot(await assertGitRepository(repoPath));
}

async function headAtRoot(root) {
  const { stdout } = await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: root });
  return stdout.trim();
}

export const currentHead = headCommit;

export async function statusPorcelain(repoPath) {
  return statusAtRoot(await assertGitRepository(repoPath));
}

async function statusAtRoot(root) {
  const { stdout } = await runGit(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: root });
  return stdout;
}

export async function isDirty(repoPath) {
  return (await statusPorcelain(repoPath)).length > 0;
}

/** Inspect a registered worktree's HEAD and local files in one Git command. */
export async function worktreeStatus(worktreePath, { includeIgnored = false } = {}) {
  const { stdout } = await runGit([
    'status', '--porcelain=v2', '--branch', '--untracked-files=all', '--ignore-submodules=none',
    ...(includeIgnored ? ['--ignored=matching'] : []),
  ], { cwd: worktreePath, env: { GIT_OPTIONAL_LOCKS: '0' } });
  const rows = stdout.split('\n').filter(Boolean);
  const head = rows.find((row) => row.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  return {
    head,
    detached: rows.includes('# branch.head (detached)'),
    dirty: rows.some((row) => !row.startsWith('# ')),
  };
}

export function isPromotedKnowledgeChange(statusLine) {
  // A quoted path can contain spaces. Renames may cross the knowledge
  // boundary, so check both paths before allowing an integration.
  const paths = statusLine.slice(3).split(' -> ');
  return paths.every((value) => {
    const path = value.replace(/^"|"$/g, '');
    return path.startsWith('.workspace/history/compositions/')
      || path.startsWith('.workspace/history/runs/')
      || path.startsWith('.workspace/proposals/');
  });
}

export async function snapshotRepository(repoPath) {
  const root = await assertGitRepository(repoPath);
  const [branch, head, status] = await Promise.all([
    branchAtRoot(root),
    headAtRoot(root),
    statusAtRoot(root),
  ]);
  return {
    path: root,
    root,
    branch,
    head,
    dirty: status.length > 0,
    status,
  };
}

export const snapshotRepo = snapshotRepository;

export async function snapshotRepositories(repositories) {
  if (!Array.isArray(repositories)) throw new TypeError('Repositories must be an array');
  return Promise.all(repositories.map((repository) => snapshotRepository(
    typeof repository === 'string' ? repository : repository.path,
  )));
}

/** The on-disk identity shared by a main checkout and its linked worktrees. */
export async function gitCommonDirectory(cwd: string) {
  const { stdout } = await runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
  return realpath(stdout.replace(/\r?\n$/, ''));
}

export async function listGitWorktrees(cwd: string) {
  const { stdout } = await runGit(['worktree', 'list', '--porcelain', '-z'], { cwd });
  return stdout.split('\0\0').filter(Boolean).map((record) => {
    const fields = new Map<string, string>(record.split('\0').map((field): [string, string] => {
      const space = field.indexOf(' ');
      return space < 0 ? [field, ''] : [field.slice(0, space), field.slice(space + 1)];
    }));
    return {
      path: fields.get('worktree'),
      head: fields.get('HEAD'),
      branch: fields.get('branch')?.replace(/^refs\/heads\//, ''),
      bare: fields.has('bare'),
      detached: fields.has('detached'),
      locked: fields.has('locked'),
      prunable: fields.has('prunable'),
    };
  });
}
