import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../src/cli.js';

const exec = promisify(execFile);

async function runWs(cwd, args) {
  let stdout = '';
  const stream = { write(chunk) { stdout += String(chunk); return true; } };
  await main(args, { cwd, stdout: stream });
  return { stdout, stderr: '' };
}

async function git(cwd, args) {
  return exec('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

// The managed test environment disallows real TCP listeners. This preserves
// the allocator path while making the port probe deterministic and harmless.
async function withPortProbe(callback) {
  const originalListen = net.Server.prototype.listen;
  net.Server.prototype.listen = function patchedListen(...args) {
    const callbackArg = args.find((value) => typeof value === 'function');
    queueMicrotask(() => callbackArg?.call(this));
    return this;
  };
  try { return await callback(); } finally { net.Server.prototype.listen = originalListen; }
}

test('CLI runs an isolated candidate through inspect, integrate, and cleanup', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'ws-cli-'));
  await git(repo, ['init', '-q']);
  await git(repo, ['config', 'user.name', 'CLI Test']);
  await git(repo, ['config', 'user.email', 'cli-test@localhost']);
  // This command is committed into the repository, so the worktree can run it
  // without relying on files outside the snapshot.
await writeFile(join(repo, 'fake-agent.mjs'), `
import { writeFile } from 'node:fs/promises';
await writeFile('agent-output.txt', (process.env.WS_PROMPT ?? 'missing prompt') + '|TEST_PORT=' + (process.env.TEST_PORT ?? 'missing'));
`);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-qm', 'fixture']);

  const initialized = await runWs(repo, ['init']);
  assert.match(initialized.stdout, /workspace:/i);
  await runWs(repo, ['repo', 'add', '.']);
  await runWs(repo, ['agent', 'add', 'coder', '--command', 'node fake-agent.mjs']);
  await runWs(repo, ['agent', 'add', 'fails', '--command', 'node -e "process.exit(1)"']);
  // Integration intentionally requires a clean canonical checkout. Commit the
  // durable workspace manifest and generated coding-agent guidance; runtime
  // SQLite/logs remain ignored.
  await git(repo, ['add', '.workspace', 'system', '.gitignore', 'AGENTS.md', '.agents']);
  await git(repo, ['commit', '-qm', 'configure workspace']);
  const before = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();

  await assert.rejects(
    () => runWs(repo, ['run', 'coder', 'unknown', '--repo', 'missing', '--no-integrate', '--json']),
    /Primary repository not found/,
  );
  await assert.rejects(
    () => runWs(repo, ['run', 'coder', 'unknown', '--context-repo', 'missing', '--no-integrate', '--json']),
    /Context repository not found/,
  );

  const started = await withPortProbe(() => runWs(repo, [
    'run', 'coder', 'make', 'a', 'candidate', '--port', 'TEST_PORT', '--no-integrate', '--json',
  ]));
  const runResult = JSON.parse(started.stdout);
  assert.equal(runResult.status, 'CANDIDATE');
  assert.ok(runResult.candidate);
  assert.equal((await git(repo, ['rev-parse', 'HEAD'])).stdout.trim(), before);
  assert.equal(await exists(join(repo, 'agent-output.txt')), false, 'agent must not write canonical checkout');

  const inspected = JSON.parse((await runWs(repo, ['inspect', runResult.candidate, '--json'])).stdout);
  assert.equal(inspected.run.status, 'CANDIDATE');
  assert.equal(inspected.candidates[0].status, 'PENDING');
  const worktree = inspected.candidates[0].metadata_json.worktreePath;
  assert.equal(await exists(worktree), true, 'unintegrated candidate worktree must be preserved');
  assert.match(await readFile(join(worktree, 'agent-output.txt'), 'utf8'), /make a candidate\|TEST_PORT=\d+/);

  const listed = JSON.parse((await runWs(repo, ['runs', '--json'])).stdout);
  assert.equal(listed[0].run, runResult.run);
  const status = JSON.parse((await runWs(repo, ['status', '--json'])).stdout);
  assert.equal(status.pending_candidates[0].id, runResult.candidate);

  // Keep this worktree after integration so the explicit cleanup checks can
  // exercise an integrated historical worktree.
  await git(repo, ['worktree', 'lock', worktree]);
  const integrated = JSON.parse((await runWs(repo, ['integrate', runResult.candidate, '--json'])).stdout);
  assert.equal(await exists(worktree), true, 'automatic cleanup honors worktree locks');
  await git(repo, ['worktree', 'unlock', worktree]);
  assert.equal(integrated.status, 'INTEGRATED');
  assert.notEqual((await git(repo, ['rev-parse', 'HEAD'])).stdout.trim(), before);
  assert.equal(await exists(join(repo, 'agent-output.txt')), true, 'integration should promote candidate changes');

  // Auto-integrated runs promote a concise durable record. The record is
  // intentionally left as an uncommitted workspace knowledge change, and must
  // not prevent the next auto-integrated run.
  const second = await runWs(repo, ['run', 'coder', 'record', 'history', '--json']);
  const secondResult = JSON.parse(second.stdout);
  assert.equal(secondResult.status, 'COMPLETED');
  const historyPath = join(repo, '.workspace', 'history', 'runs', `${secondResult.run}.yaml`);
  assert.equal(await exists(historyPath), true);
  const third = await runWs(repo, ['run', 'coder', 'history', 'again', '--json']);
  assert.equal(JSON.parse(third.stdout).status, 'COMPLETED');
  assert.equal(await exists(historyPath), true);

  const pending = JSON.parse((await runWs(repo, ['run', 'coder', 'pending', '--no-integrate', '--json'])).stdout);
  const plan = JSON.parse((await runWs(repo, ['cleanup', '--dry-run', '--json'])).stdout);
  assert.ok(plan.would_remove.some((item) => item.candidate === runResult.candidate));
  assert.ok(plan.preserved.some((item) => item.candidate === pending.candidate && item.reason === 'unintegrated'));
  assert.ok(plan.preserved.some((item) => item.run === pending.run && item.kind === 'workspace-context'));
  assert.deepEqual(plan.removed, []);
  assert.equal(await exists(worktree), true);

  const localFile = join(worktree, 'local-only.txt');
  await writeFile(localFile, 'local work');
  const dirty = JSON.parse((await runWs(repo, ['cleanup', '--run', runResult.run, '--json'])).stdout);
  assert.ok(dirty.preserved.some((item) => item.candidate === runResult.candidate && /local changes/.test(item.reason)));
  assert.equal(await exists(localFile), true);
  assert.ok(!dirty.removed.some((item) => item.worktree === worktree));
  await unlink(localFile);
  await git(worktree, ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost', 'commit', '--allow-empty', '-qm', 'local commit']);
  const changed = JSON.parse((await runWs(repo, ['cleanup', '--run', runResult.run, '--dry-run', '--json'])).stdout);
  assert.ok(changed.preserved.some((item) => item.candidate === runResult.candidate && /HEAD differs/.test(item.reason)));
  await git(worktree, ['reset', '--hard', integrated.result_commit]);

  const cleaned = JSON.parse((await runWs(repo, ['cleanup', '--run', runResult.run, '--json'])).stdout);
  assert.ok(cleaned.removed.some((item) => item.candidate === runResult.candidate));
  assert.equal(await exists(worktree), false, 'integrated worktree should be removable by cleanup');
  await assert.rejects(() => runWs(repo, ['run', 'fails', 'fixture failure', '--json']), /Agent process failed/);
  const failed = JSON.parse((await runWs(repo, ['runs', '--limit', '1', '--json'])).stdout)[0];
  assert.equal(failed.status, 'FAILED');
  const failedRun = JSON.parse((await runWs(repo, ['inspect', failed.run, '--json'])).stdout);
  const failedWorktree = failedRun.repositories.find((item) => item.mutation).worktree_path;
  assert.equal(await exists(failedWorktree), true);
  const failedPlan = JSON.parse((await runWs(repo, ['cleanup', '--run', failed.run, '--dry-run', '--json'])).stdout);
  assert.ok(failedPlan.would_remove.some((item) => item.worktree === failedWorktree));
  const failedCleanup = JSON.parse((await runWs(repo, ['cleanup', '--run', failed.run, '--json'])).stdout);
  assert.ok(failedCleanup.removed.some((item) => item.worktree === failedWorktree));
  assert.equal(await exists(failedWorktree), false);
});

test('bare Runs use one worktree, explicit context is retained through review, and integration reclaims clean snapshots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ws-run-scope-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await runWs(root, ['init']);
  await git(root, ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost',
    'commit', '--allow-empty', '-qm', 'control checkout']);
  for (const name of ['app', 'peer', 'offline']) {
    const path = join(root, 'repos', name);
    await mkdir(path, { recursive: true });
    await git(path, ['init', '-qb', 'main']);
    await git(path, ['config', 'user.name', 'CLI Test']);
    await git(path, ['config', 'user.email', 'cli-test@localhost']);
    await writeFile(join(path, 'contract.txt'), name);
    await writeFile(join(path, '.gitignore'), 'generated.txt\n');
    await git(path, ['add', '.']);
    await git(path, ['commit', '-qm', 'fixture']);
    await runWs(root, ['repo', 'add', path, '--name', name]);
  }
  // Leave an empty directory inside the Git control checkout. Git must not
  // accidentally resolve the ancestor rather than the unavailable checkout.
  await rename(join(root, 'repos', 'offline'), join(root, 'offline-fixture'));
  await mkdir(join(root, 'repos', 'offline'));
  await runWs(root, ['agent', 'add', 'fixture', '--command', 'node -e ""']);
  await runWs(root, ['agent', 'add', 'generated', '--command', "node -e \"require('fs').writeFileSync('generated.txt','local output')\""]);
  const run = async (...args) => JSON.parse((await runWs(root, ['run', ...args, '--json'])).stdout);
  const inspect = async (id) => JSON.parse((await runWs(root, ['inspect', id, '--json'])).stdout);
  await assert.rejects(() => run('fixture', 'explicitly offline', '--context-repo', 'offline'), /[Rr]epository|rev-parse/);

  const bare = await run('fixture', 'without context selection');
  const bareRecord = await inspect(bare.run);
  assert.equal(bare.status, 'COMPLETED');
  assert.deepEqual(bareRecord.repositories.map((item) => item.name ?? item.repo_name), ['app']);
  assert.equal(await exists(bareRecord.candidates[0].worktree_path), false);
  assert.equal(await exists(join(root, '.workspace', 'runtime', 'worktrees', bare.run)), false);
  assert.equal(await exists(join(root, '.workspace', 'history', 'runs', bare.run + '.yaml')), true);

  const profilePath = join(root, '.workspace', 'agents', 'fixture.yaml');
  await writeFile(profilePath, await readFile(profilePath, 'utf8') + 'context_scope: { repositories: all }\n');
  await assert.rejects(() => run('fixture', 'conflicting selects', '--no-context-repos', '--context-repo', 'peer'), /mutually exclusive/);
  const overridden = await run('fixture', 'narrow legacy profile', '--no-context-repos');
  assert.deepEqual((await inspect(overridden.run)).run.snapshot.repos.map((item) => item.name), ['app']);

  const scoped = await run('fixture', 'with selected context', '--context-repo', 'peer', '--no-integrate');
  const pendingRecord = await inspect(scoped.run);
  const peer = pendingRecord.repositories.find((item) => item.context);
  assert.equal(scoped.status, 'CANDIDATE');
  assert.deepEqual(pendingRecord.run.snapshot.repos.map((item) => item.name), ['app', 'peer']);
  assert.equal(await readFile(join(peer.worktree_path, 'contract.txt'), 'utf8'), 'peer');
  assert.equal(await exists(pendingRecord.candidates[0].worktree_path), true);
  await runWs(root, ['integrate', scoped.candidate]);
  assert.equal(await exists(peer.worktree_path), false);
  assert.equal(await exists(pendingRecord.candidates[0].worktree_path), false);

  const kept = await run('generated', 'with ignored output');
  const keptRecord = await inspect(kept.run);
  assert.equal(kept.status, 'COMPLETED');
  assert.equal(await readFile(join(keptRecord.candidates[0].worktree_path, 'generated.txt'), 'utf8'), 'local output');
  assert.ok(keptRecord.events.some((event) => event.type === 'cleanup.preserved'));
  const editsContext = join(root, 'edits-context.mjs');
  await writeFile(editsContext, `
    import { execFileSync } from 'node:child_process';
    import { delimiter } from 'node:path';
    const path = process.env.WS_CONTEXT_PATHS.split(delimiter).at(-1);
    execFileSync('git', ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost',
      'commit', '--allow-empty', '-qm', 'unauthorized context commit'], { cwd: path });
  `);
  await runWs(root, ['agent', 'add', 'edits-context', '--command', `node "${editsContext}"`]);
  await assert.rejects(() => run('edits-context', 'commits in context', '--context-repo', 'peer'), /modified context-only/);
  const failure = JSON.parse((await runWs(root, ['runs', '--limit', '1', '--json'])).stdout)[0];
  const failedRecord = await inspect(failure.run);
  assert.equal(failure.status, 'FAILED');
  assert.equal(failedRecord.candidates.length, 0);
  assert.equal(await exists(failedRecord.repositories.find((item) => item.context).worktree_path), true);
});

test('installs a pinned workspace skill, resolves it in composition, and snapshots it for global review', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ws-skill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const member = join(root, 'member');
  const coordinator = join(root, 'coordinator');
  const source = join(root, 'source');
  await Promise.all([mkdir(source), mkdir(member), mkdir(coordinator)]);
  await git(source, ['init', '-q']);
  const packagePath = join(source, 'skills', 'review');
  await mkdir(join(packagePath, 'assets'), { recursive: true });
  const descriptor = '---\nname: review\ndescription: Review a change\n---\n\nUse the committed checklist.\n';
  const binary = Buffer.from([0, 0x80, 0xff]);
  await writeFile(join(packagePath, 'SKILL.md'), descriptor);
  await writeFile(join(packagePath, 'assets', 'sample.bin'), binary);
  await git(source, ['add', '.']);
  await git(source, ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost', 'commit', '-qm', 'skill']);
  const revision = (await git(source, ['rev-parse', 'HEAD'])).stdout.trim();
  await writeFile(join(packagePath, 'SKILL.md'), 'Working-tree edit');

  await runWs(root, ['init', member]);
  await runWs(member, ['repo', 'add', '.', '--name', 'target']);
  const install = JSON.parse((await runWs(member, [
    'skill', 'install', source, 'skills/review', '--ref', revision, '--json',
  ])).stdout);
  assert.equal(install.source.commit, revision);
  assert.equal(install.source.path, 'skills/review');
  assert.equal(await readFile(join(install.path, 'SKILL.md'), 'utf8'), descriptor);
  assert.deepEqual(await readFile(join(install.path, 'assets', 'sample.bin')), binary);
  await assert.rejects(() => runWs(member, ['skill', 'install', source, 'skills/review']), /Destination already exists/);

  await runWs(root, ['init', coordinator]);
  await runWs(coordinator, ['compose', 'create', 'work']);
  await runWs(coordinator, ['compose', 'add', 'member', member]);
  const context = JSON.parse((await runWs(coordinator, [
    'compose', 'context', '--member', 'member', '--repo', 'target',
    '--allow-read', 'skills', '--skill', 'review', '--json',
  ])).stdout);
  assert.equal(context.sources.find((entry) => entry.kind === 'skill')?.content, descriptor);

  const proposal = JSON.parse((await runWs(member, [
    'skill', 'propose-global', 'review', '--reason', 'Used across repositories', '--json',
  ])).stdout);
  assert.equal(proposal.status, 'proposed');
  assert.equal(proposal.target, 'global');
  assert.equal(proposal.installed_from.commit, revision);
  assert.match(proposal.source_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(await readFile(join(proposal.path, 'review', 'assets', 'sample.bin')), binary);
  assert.equal(await readFile(join(proposal.path, 'review', 'SKILL.md'), 'utf8'), descriptor);

  await symlink('SKILL.md', join(packagePath, 'alias.md'));
  await git(source, ['add', '.']);
  await git(source, ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost', 'commit', '-qm', 'symlink']);
  await assert.rejects(() => runWs(member, ['skill', 'install', source, 'skills/review']), /Unsupported Git entry/);
  assert.equal(await readFile(join(install.path, 'SKILL.md'), 'utf8'), descriptor);
});

test('retains memory between sessions, scopes it by repository and task, and prunes expired notes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ws-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await runWs(root, ['init']);
  await git(root, ['-c', 'user.name=CLI Test', '-c', 'user.email=cli-test@localhost', 'commit', '--allow-empty', '-qm', 'fixture']);
  await runWs(root, ['repo', 'add', '.', '--name', 'target']);
  await mkdir(join(root, 'other'));
  await git(join(root, 'other'), ['init', '-q']);
  await runWs(root, ['repo', 'add', 'other', '--name', 'other']);

  const options = ['--repo', 'target', '--task', 'contract-test', '--json'];
  const note = JSON.parse((await runWs(root, [
    'memory', 'add', 'Try the fixture with the service running.', '--ttl-hours', '1', ...options,
  ])).stdout);
  assert.equal(note.revision, (await git(root, ['rev-parse', 'HEAD'])).stdout.trim());
  assert.equal(Date.parse(note.expires_at) - Date.parse(note.created_at), 3_600_000);

  const cli = new URL('../../bin/ws.js', import.meta.url);
  const list = async (args: string[]) => JSON.parse((await exec(process.execPath, [cli.pathname, 'memory', 'list', ...args], { cwd: root })).stdout);
  assert.deepEqual(await list(options), [note]);
  assert.deepEqual(await list(['--repo', 'target', '--task', 'other-task', '--json']), []);
  assert.deepEqual(await list(['--repo', 'other', '--task', 'contract-test', '--json']), []);
  await assert.rejects(() => runWs(root, ['memory', 'add', 'Invalid TTL', '--ttl-hours', '0', ...options]), /Memory TTL/);

  const db = new DatabaseSync(join(root, '.workspace', 'runtime', 'workspace.db'));
  try {
    db.prepare('UPDATE memory_notes SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', note.id);
  } finally {
    db.close();
  }
  assert.deepEqual(await list(options), []);
  assert.deepEqual(JSON.parse((await runWs(root, ['memory', 'prune', '--json'])).stdout), { removed: 1 });
});
