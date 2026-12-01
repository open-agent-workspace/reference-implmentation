import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { main } from '../src/cli.js';

const exec = promisify(execFile);

async function git(cwd, args) {
  return exec('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
}

async function runWs(cwd, args) {
  let stdout = '';
  const stream = { write(chunk) { stdout += String(chunk); return true; } };
  await main(args, { cwd, stdout: stream });
  return stdout;
}

async function fixture(parent, name) {
  const bare = join(parent, `${name}.git`);
  const source = join(parent, `${name}-source`);
  await git(parent, ['init', '--bare', '-q', bare]);
  await git(parent, ['init', '-q', source]);
  await git(source, ['config', 'user.name', 'CLI Test']);
  await git(source, ['config', 'user.email', 'cli-test@localhost']);
  await exec(process.execPath, ['-e', `require('node:fs').writeFileSync(${JSON.stringify(join(source, 'README.md'))}, 'fixture\\n')`]);
  await git(source, ['add', '.']);
  await git(source, ['commit', '-qm', 'fixture']);
  await git(source, ['remote', 'add', 'origin', bare]);
  await git(source, ['push', '-q', '-u', 'origin', 'HEAD']);
  return { bare, source };
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

test('repo add infers and persists origin URL, and generated guidance follows mutations', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'ws-cli-repo-add-'));
  const workspace = join(parent, 'workspace');
  const { bare, source } = await fixture(parent, 'inferred');
  await exec('mkdir', ['-p', workspace]);

  await runWs(workspace, ['init']);
  assert.equal(await exists(join(workspace, '.git')), true);
  const added = JSON.parse(await runWs(workspace, ['repo', 'add', source, '--name', 'source', '--json']));
  assert.equal(added.name, 'source');
  assert.equal(added.url, bare);
  const manifest = await readFile(join(workspace, '.workspace', 'workspace.yaml'), 'utf8');
  assert.match(manifest, new RegExp(`url: ${bare.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}`));
  const agents = await readFile(join(workspace, 'AGENTS.md'), 'utf8');
  assert.match(agents, /`source`/);
  assert.match(await readFile(join(workspace, '.agents', 'skills', 'workspace-navigation', 'SKILL.md'), 'utf8'), /Workspace navigation/);
  assert.match(await readFile(join(workspace, '.agents', 'skills', 'workspace-runs', 'SKILL.md'), 'utf8'), /Workspace Runs/);
});

test('repo clone defaults to repos and sync rematerializes missing URL-backed repositories', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'ws-cli-repo-clone-'));
  const workspace = join(parent, 'workspace');
  const { bare } = await fixture(parent, 'cloned');
  await exec('mkdir', ['-p', workspace]);
  await runWs(workspace, ['init']);

  const cloned = JSON.parse(await runWs(workspace, ['repo', 'clone', bare, '--json']));
  const destination = join(workspace, 'repos', 'cloned');
  assert.equal(cloned.name, 'cloned');
  assert.equal(cloned.path, 'repos/cloned');
  assert.equal(cloned.url, bare);
  assert.equal(await exists(join(destination, '.git')), true);

  await rm(destination, { recursive: true, force: true });
  const synced = JSON.parse(await runWs(workspace, ['repo', 'sync', 'cloned', '--json']));
  assert.equal(synced[0].materialized, true);
  assert.equal(synced[0].path, destination);
  assert.equal(await exists(join(destination, '.git')), true);

  const listed = JSON.parse(await runWs(workspace, ['repo', 'list', '--json']));
  assert.equal(listed[0].url, bare);
  assert.equal((await stat(destination)).isDirectory(), true);

  const custom = JSON.parse(await runWs(workspace, [
    'repo', 'clone', bare,
    '--name', 'custom',
    '--path', 'repos/custom-checkout',
    '--json',
  ]));
  assert.equal(custom.path, 'repos/custom-checkout');
  assert.equal(await exists(join(workspace, 'repos', 'custom-checkout', '.git')), true);
  await assert.rejects(
    () => runWs(workspace, [
      'repo', 'clone', bare,
      '--name', 'escape',
      '--path', '../escape',
      '--json',
    ]),
    /Unsafe repository destination/,
  );
});

test('generate refreshes workspace files without removing user-authored AGENTS content', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'ws-cli-generate-'));
  await runWs(workspace, ['init']);
  const agentsPath = join(workspace, 'AGENTS.md');
  const existing = await readFile(agentsPath, 'utf8');
  await import('node:fs/promises').then(({ writeFile }) => writeFile(agentsPath, `# Local rules\n\n${existing}`));
  const result = JSON.parse(await runWs(workspace, ['generate', '--json']));
  assert.equal(result.agentsPath, agentsPath);
  assert.match(await readFile(agentsPath, 'utf8'), /# Local rules/);
  assert.equal(await exists(join(workspace, '.agents', 'skills', 'workspace-navigation', 'agents', 'openai.yaml')), true);
  assert.equal(await exists(join(workspace, '.agents', 'skills', 'workspace-runs', 'agents', 'openai.yaml')), true);
});

test('workspaces reuse a checkout, see each other, and add worktrees only on request', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'ws-shared-checkouts-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const previousState = process.env.WS_LOCAL_STATE_DIR;
  process.env.WS_LOCAL_STATE_DIR = join(parent, 'state');
  t.after(() => {
    if (previousState === undefined) delete process.env.WS_LOCAL_STATE_DIR;
    else process.env.WS_LOCAL_STATE_DIR = previousState;
  });

  const { bare, source } = await fixture(parent, 'shared repo');
  const alpha = join(parent, 'alpha');
  const beta = join(parent, 'beta');
  const json = async (workspace, ...args) => JSON.parse(await runWs(workspace, [...args, '--json']));
  const inventory = (workspace) => json(workspace, 'repo', 'worktrees', 'app');
  const manifest = (workspace) => join(workspace, '.workspace', 'workspace.yaml');
  for (const workspace of [alpha, beta]) {
    await mkdir(workspace);
    await runWs(workspace, ['init']);
    await runWs(workspace, ['repo', 'declare', bare, '--name', 'app']);
  }

  const originalAlpha = await readFile(manifest(alpha), 'utf8');
  const originalBeta = await readFile(manifest(beta), 'utf8');
  await assert.rejects(() => inventory(beta), /No checkout available/);
  await runWs(alpha, ['repo', 'bind', 'app', source]);
  assert.equal((await inventory(beta)).length, 1, 'discovery works before a workspace binds');
  assert.equal((await json(beta, 'repo', 'list'))[0].path, undefined, 'discovery does not bind');
  const [sync] = await json(beta, 'repo', 'sync');
  assert.equal(sync.path, source);
  assert.equal(sync.reused, true);
  assert.equal(sync.materialized, false);
  assert.equal(await exists(join(beta, 'repos', 'app')), false);
  const shared = await inventory(alpha);
  assert.equal(shared.length, 1);
  assert.deepEqual(shared[0].workspaces.map(({ name }) => name), ['alpha', 'beta']);
  assert.equal((await json(beta, 'validate')).valid, true);

  const linked = await json(beta, 'repo', 'worktree', 'app', '--branch', 'beta-edit');
  assert.equal(linked.path, join(beta, 'repos', 'app'));
  const worktrees = await inventory(alpha);
  assert.equal(worktrees.length, 2);
  assert.deepEqual(worktrees.map(({ workspaces }) => workspaces.map(({ name }) => name)), [['alpha'], ['beta']]);
  assert.equal((await inventory(beta)).find(({ current }) => current).branch, 'beta-edit');
  assert.equal(await readFile(manifest(alpha), 'utf8'), originalAlpha);
  assert.equal(await readFile(manifest(beta), 'utf8'), originalBeta);

  await assert.rejects(() => json(beta, 'repo', 'worktree', 'app', '--branch', 'duplicate'), /destination already exists/);
  await assert.rejects(() => json(beta, 'repo', 'worktree', 'app', '--branch', 'duplicate', '--path', '../escape'), /Unsafe repository destination/);
  const centralBranch = (await git(source, ['branch', '--show-current'])).stdout.trim();
  await assert.rejects(() => json(beta, 'repo', 'worktree', 'app', '--branch', centralBranch, '--path', 'repos/duplicate'), /already exists/);
  const other = await fixture(parent, 'other');
  await assert.rejects(() => json(beta, 'repo', 'bind', 'app', other.source), /origin does not match/);
  assert.equal((await inventory(beta)).length, 2);

  const editor = join(parent, 'edit.mjs');
  await writeFile(editor, "import { writeFileSync } from 'node:fs'; writeFileSync('README.md', 'edited by the Run');\n");
  await runWs(beta, ['agent', 'add', 'editor', '--command', `node "${editor}"`]);
  const run = await json(beta, 'run', 'editor', 'make one edit', '--no-integrate');
  assert.equal(run.status, 'CANDIDATE');
  assert.equal((await inventory(alpha)).length, 3, 'a writable Run creates one more worktree');
  const pending = await json(beta, 'cleanup', '--run', run.run);
  assert.ok(pending.preserved.some((item) => item.candidate === run.candidate));
  await json(beta, 'integrate', run.candidate);
  assert.equal((await inventory(alpha)).length, 2, 'integration reclaims the Run worktree');
  assert.equal(await readFile(join(source, 'README.md'), 'utf8'), 'fixture\n');
  assert.equal(await readFile(join(linked.path, 'README.md'), 'utf8'), 'edited by the Run');

  // Stale explicit bindings never trigger an extra clone.
  await git(source, ['worktree', 'remove', linked.path]);
  await assert.rejects(() => json(beta, 'repo', 'sync', 'app'), /Bound checkout is unavailable/);
  assert.equal((await inventory(alpha)).length, 1);

  const otherWorkspace = join(parent, 'other-workspace');
  await mkdir(otherWorkspace);
  await runWs(otherWorkspace, ['init']);
  await runWs(otherWorkspace, ['repo', 'clone', bare, '--name', 'app']);
  const unbound = join(parent, 'unbound');
  await mkdir(unbound);
  await runWs(unbound, ['init']);
  await runWs(unbound, ['repo', 'declare', bare, '--name', 'app']);
  await assert.rejects(() => json(unbound, 'repo', 'sync', 'app'), /Multiple local checkouts match/);
  assert.equal(await exists(join(unbound, 'repos', 'app')), false);
  await runWs(unbound, ['repo', 'bind', 'app', source]);
  assert.deepEqual((await inventory(unbound))[0].workspaces.map(({ name }) => name), ['alpha', 'unbound']);
});
