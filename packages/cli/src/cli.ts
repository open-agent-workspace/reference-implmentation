import { access, lstat, rm, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { parseArgs, rejectUnknown, requirePositional } from './args.js';
import { printValue } from './output.js';
import {
  renderCompositionContext,
  rehydrateCompositionContext,
  resolveCompositionContext,
  loadCompositionTask,
  compositionTaskHash,
  inspectCompositionTask,
  dispatchCompositionStep,
  createComposition,
  addCompositionMember,
  removeCompositionMember,
  relocateCompositionMember,
  inspectComposition,
  validateComposition,
  WorkspaceError,
  headCommit,
  currentBranch,
  isDirty,
  RunOrchestrator,
  openStore,
  addRepository,
  bindRepository,
  createRepositoryWorktree,
  repositoryWorktrees,
  cloneRepository,
  createAgentProfile,
  discoverWorkspace,
  generateWorkspaceAgentFiles,
  initWorkspace,
  installWorkspaceSkill,
  proposeGlobalSkill,
  loadAgentProfile,
  materializeMissingRepositories,
  materializeRepository,
  repositoryRoot,
  workspacePaths,
  CommandAgentProvider,
  tokenizeCommand,
  GitWorktreeExecutionProvider,
  hashContextDirectory,
  mapRunRepositories,
  GitIntegrationProvider,
  ProcessResourceProvider,
  FileKnowledgeProvider,
  runGit,
  worktreeStatus,
  listGitWorktrees,
  discoverResources,
  discoverDependencies,
  loadSystemModel,
  validateSystemModel,
} from '@agentic-workspace/core';

const VERSION = '0.3.0';
const HELP = `Agentic Engineering Workspace reference CLI

Usage:
  ws init [directory] [--name <name>]
  ws repo add <path> [--name <name>] [--role <role>] [--url <git-url>]
  ws repo clone <git-url> [--name <name>] [--role <role>] [--path <repos/name>]
  ws repo declare <git-url> [--name <name>] [--role <role>]
  ws repo bind <name> <checkout> [--json]
  ws repo worktrees <name> [--json]
  ws repo worktree <name> --branch <new-branch> [--base <ref>] [--path <repos/name>] [--json]
  ws repo sync [name]
  ws repo list [--json]
  ws compose create [name] [--json]
  ws compose add <alias> <workspace-path> [--role <role>] [--access read-only|read-write] [--json]
  ws compose remove <alias> [--json]
  ws compose relocate <alias> <workspace-path> [--json]
  ws compose list|inspect|validate [--json]
  ws compose context --member <alias> --repo <name> [--allow-read instructions|context|skills ...]
         [--task-path <path> ...] [--shared <path> ...] [--skill <id> ...] [--json]
  ws compose task validate|inspect <file> [--json]
  ws compose task context <file> --step <id> [--json]
  ws compose task run <file> --step <id> [--attempt <n>] [--expect-context <sha256>] [--json]
  ws discover [--system <id>] [--layer <id>] [--kind <kind>] [--json]
  ws dependencies [--repository <name>] [--module <path>] [--direction incoming|outgoing|both] [--kind <kind>] [--json]
  ws validate [--json]
  ws generate [--json]
  ws skill install <git-checkout> <skill-path> [--ref <git-ref>] [--json]
  ws skill propose-global <name> --reason <reason> [--json]
  ws memory add <note> --repo <name> --task <id> [--ref <git-ref>] [--ttl-hours <hours>] [--json]
  ws memory list --repo <name> --task <id> [--json]
  ws memory prune [--json]
  ws agent add <name> [--command <argv>] [--concurrency allow|forbid]
  ws run <agent> [objective] [--repo <name>] [--context-repo <name> ... | --no-context-repos]
         [--intent <json>] [--port <ENV_NAME> ...] [--integrate|--no-integrate]
  ws runs [--limit <n>] [--json]
  ws status [--reconcile] [--json]
  ws inspect <run-or-candidate-id> [--json]
  ws integrate <candidate-id> [--json]
  ws cleanup [--dry-run] [--run <id>] [--json]

Environment:
  WS_DEBUG=1       Print stack traces for failures
`;

function output(value, options, context) {
  printValue(value, { json: options.json, stream: context.stdout });
}

function jsonIntent(value) {
  if (!value) return {};
  try {
    const result = JSON.parse(value);
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error();
    return result;
  } catch {
    throw new WorkspaceError('--intent must be a JSON object');
  }
}

function runtime(workspace) {
  const paths = workspacePaths(workspace);
  const store = openStore(workspace);
  const resources = new ProcessResourceProvider({ db: store.db, store, runtimeDir: paths.runtimeDir });
  const git = new GitWorktreeExecutionProvider();
  const agent = new CommandAgentProvider({ processProvider: resources, runtimeDir: paths.runtimeDir });
  const validate = async ({ candidate, worktreePath }) => {
    const runId = candidate.run_id ?? candidate.runId;
    const run = store.getRun(runId);
    if (!run) throw new WorkspaceError(`Run not found for candidate: ${runId}`);
    const profile = loadAgentProfile(workspace, run.profile);
    const commands = profile.validation ?? [];
    let instructions = profile.instructions ?? '';
    if (run.intent?.resolved_context) {
      instructions = [renderCompositionContext(rehydrateCompositionContext(run.intent.resolved_context)), instructions].filter(Boolean).join('\n\nAgent profile instructions:\n');
    }
    const contextPaths = run.context_paths_json ?? [];
    const values = {
      prompt: run.purpose ?? run.objective ?? '',
      instructions,
      worktree: worktreePath,
      cwd: worktreePath,
      workspace: workspace.root,
      context: contextPaths.join(process.platform === 'win32' ? ';' : ':'),
      context_paths: contextPaths.join(process.platform === 'win32' ? ';' : ':'),
      run_id: runId,
    };
    const expand = (value) => String(value).replace(
      /\{(prompt|instructions|worktree|cwd|workspace|context|context_paths|run_id)\}/g,
      (_all, key) => values[key] ?? '',
    );
    const evidence = [];
    for (let index = 0; index < commands.length; index += 1) {
      const argv = (Array.isArray(commands[index]) ? commands[index] : tokenizeCommand(commands[index])).map(expand);
      const result = await resources.runProcess({
        runId,
        command: argv[0],
        args: argv.slice(1),
        cwd: worktreePath,
        env: {
          WS_RUN_ID: runId,
          WS_WORKTREE: worktreePath,
          WS_WORKSPACE: workspace.root,
          WS_CONTEXT_PATHS: values.context_paths,
          WS_PROMPT: values.prompt,
          WS_AGENT_INSTRUCTIONS: values.instructions,
          WS_VALIDATION_INDEX: String(index + 1),
        },
        label: `integration-validation-${String(index + 1).padStart(3, '0')}`,
      });
      evidence.push({ command: argv, success: result.success, exitCode: result.exitCode, stdoutLog: result.stdoutLog, stderrLog: result.stderrLog });
      if (!result.success) {
        store.updateCandidate(candidate.id, { validation: { success: false, phase: 'integration', commands: evidence } });
        return false;
      }
    }
    if (commands.length) store.updateCandidate(candidate.id, { validation: { success: true, phase: 'integration', commands: evidence } });
    return true;
  };
  const integrator = new GitIntegrationProvider({ store, validate });
  const knowledge = new FileKnowledgeProvider({ workspaceDir: workspace.workspaceDir });
  const runs = new RunOrchestrator({
    workspace,
    store,
    git,
    agent,
    resources,
    integration: integrator,
    knowledge,
    runtimeDir: paths.runtimeDir,
  });
  return { paths, store, resources, git, agent, integrator, knowledge, runs };
}

function closeRuntime(value) {
  value?.store?.close();
}

async function commandInit(positionals, options, context) {
  rejectUnknown(options, ['name', 'json']);
  const workspace = initWorkspace(positionals[1] ?? context.cwd, { name: options.name });
  if (!(await pathExists(join(workspace.root, '.git')))) {
    await runGit(['init', '--quiet', workspace.root], { cwd: workspace.root });
  }
  const generated = generateWorkspaceAgentFiles(workspace);
  const state = runtime(workspace);
  closeRuntime(state);
  output({ workspace: workspace.root, id: workspace.config.id, config: workspace.configPath, generated }, options, context);
}

async function pathExists(path) {
  try { await access(path); return true; } catch { return false; }
}

function commandGenerate(positionals, options, context) {
  rejectUnknown(options, ['json']);
  if (positionals.length > 1) throw new WorkspaceError('ws generate does not accept positional arguments');
  const workspace = discoverWorkspace(context.cwd);
  const generated = generateWorkspaceAgentFiles(workspace);
  output(generated, options, context);
}

async function commandRepoClone(workspace, positionals, options, context) {
  rejectUnknown(options, ['name', 'role', 'path', 'json']);
  const url = requirePositional(positionals, 2, 'Git repository URL');
  const repository = await cloneRepository(workspace, url, {
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.path !== undefined ? { path: options.path } : {}),
  });
  output(repository, options, context);
}

async function commandRepoSync(workspace, positionals, options, context) {
  rejectUnknown(options, ['json']);
  if (positionals.length > 3) throw new WorkspaceError('Only one repository name may be supplied to repo sync');
  const requested = positionals[2];
  const rows = requested
    ? [await materializeRepository(workspace, requested)]
    : await materializeMissingRepositories(workspace);
  output(rows, options, context);
}

async function commandRepo(positionals, options, context) {
  const action = requirePositional(positionals, 1, 'repo action');
  const workspace = discoverWorkspace(context.cwd);
  if (action === 'add') {
    rejectUnknown(options, ['name', 'role', 'url', 'json']);
    const path = requirePositional(positionals, 2, 'repository path');
    const absolutePath = resolve(context.cwd, path);
    const repository = await addRepository(workspace, absolutePath, {
      name: options.name,
      role: options.role,
      ...(options.url !== undefined ? { url: options.url } : {}),
    });
    generateWorkspaceAgentFiles(workspace);
    output(repository, options, context);
    return;
  }
  if (action === 'declare') {
    rejectUnknown(options, ['name', 'role', 'json']);
    if (positionals.length !== 3) throw new WorkspaceError('Usage: ws repo declare <git-url>');
    const url = requirePositional(positionals, 2, 'Git repository URL');
    output(await addRepository(workspace, undefined, { url, name: options.name, role: options.role }), options, context);
    return;
  }
  if (action === 'bind') {
    rejectUnknown(options, ['json']);
    if (positionals.length !== 4) throw new WorkspaceError('Usage: ws repo bind <name> <checkout>');
    output(await bindRepository(workspace, positionals[2], resolve(context.cwd, positionals[3])), options, context);
    return;
  }
  if (action === 'worktrees' || action === 'worktree') {
    rejectUnknown(options, action === 'worktrees' ? ['json'] : ['branch', 'base', 'path', 'json']);
    if (positionals.length !== 3) throw new WorkspaceError(`Usage: ws repo ${action} <name>`);
    const result = action === 'worktrees'
      ? await repositoryWorktrees(workspace, positionals[2])
      : await createRepositoryWorktree(workspace, positionals[2], options);
    if (!options.json && Array.isArray(result)) {
      output(result.map(({ path, branch, head, current, workspaces }) => ({
        path, branch, revision: head?.slice(0, 12), current,
        workspaces: workspaces.map((member) => `${member.name}/${member.repository}`),
      })), options, context);
    } else {
      output(result, options, context);
    }
    return;
  }
  if (action === 'clone') {
    return commandRepoClone(workspace, positionals, options, context);
  }
  if (action === 'sync') {
    return commandRepoSync(workspace, positionals, options, context);
  }
  if (action === 'list') {
    rejectUnknown(options, ['json']);
    const rows = [];
    for (const repo of workspace.repositories) {
      let revision;
      try { revision = (await headCommit(repo.path)).slice(0, 12); } catch { revision = 'unborn'; }
      rows.push({ name: repo.name, role: repo.role, revision, path: repo.path, ...(repo.url ? { url: repo.url } : {}) });
    }
    output(rows, options, context);
    return;
  }
  throw new WorkspaceError(`Unknown repo action: ${action}`);
}

function commandDiscover(positionals, options, context) {
  rejectUnknown(options, ['system', 'layer', 'kind', 'json']);
  if (positionals.length > 1) throw new WorkspaceError('ws discover does not accept positional arguments');
  const workspace = discoverWorkspace(context.cwd);
  const rows = discoverResources(workspace, {
    ...(options.system !== undefined ? { system: options.system } : {}),
    ...(options.layer !== undefined ? { layer: options.layer } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
  });
  output(rows, options, context);
}

function dependencyEndpointLabel(endpoint) {
  if (!endpoint?.module) return endpoint?.repository ?? '';
  return `${endpoint.repository}:${endpoint.module}`;
}

function commandDependencies(positionals, options, context) {
  rejectUnknown(options, ['repository', 'module', 'direction', 'kind', 'json']);
  if (positionals.length > 1) throw new WorkspaceError('ws dependencies does not accept positional arguments');
  const workspace = discoverWorkspace(context.cwd);
  const dependencies = discoverDependencies(workspace, {
    ...(options.repository !== undefined ? { repository: options.repository } : {}),
    ...(options.module !== undefined ? { module: options.module } : {}),
    ...(options.direction !== undefined ? { direction: options.direction } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
  });
  if (options.json) {
    output(dependencies, options, context);
    return;
  }
  output(dependencies.map((dependency) => ({
    id: dependency.id,
    from: dependencyEndpointLabel(dependency.from),
    to: dependencyEndpointLabel(dependency.to),
    kind: dependency.kind,
    required: dependency.required === undefined ? true : dependency.required,
  })), options, context);
}

function commandValidate(positionals, options, context) {
  rejectUnknown(options, ['json']);
  if (positionals.length > 1) throw new WorkspaceError('ws validate does not accept positional arguments');
  const workspace = discoverWorkspace(context.cwd);
  const report = validateSystemModel(workspace);
  output({
    valid: report.valid,
    derived: report.derived,
    errors: report.errors,
    warnings: report.warnings,
  }, options, context);
  if (!report.valid) throw new WorkspaceError(`System validation failed with ${report.errors.length} error${report.errors.length === 1 ? '' : 's'}`);
}

function commandAgent(positionals, options, context) {
  const action = requirePositional(positionals, 1, 'agent action (add)');
  if (action !== 'add') throw new WorkspaceError(`Unknown agent action: ${action}`);
  rejectUnknown(options, ['command', 'provider', 'concurrency', 'port', 'json']);
  const workspace = discoverWorkspace(context.cwd);
  const name = requirePositional(positionals, 2, 'agent profile name');
  if (options.concurrency && !['allow', 'forbid'].includes(options.concurrency)) {
    throw new WorkspaceError('--concurrency must be allow or forbid');
  }
  const profile = createAgentProfile(workspace, name, {
    command: options.command,
    provider: options.provider,
    concurrency: options.concurrency,
    ports: options.port,
  });
  output(profile, options, context);
}

async function commandRun(positionals, options, context) {
  rejectUnknown(options, ['repo', 'context-repo', 'no-context-repos', 'intent', 'port', 'integrate', 'no-integrate', 'json']);
  if (options.integrate && options['no-integrate']) {
    throw new WorkspaceError('--integrate and --no-integrate are mutually exclusive');
  }
  if (options['no-context-repos'] !== undefined && options['no-context-repos'] !== true) {
    throw new WorkspaceError('--no-context-repos does not accept a value');
  }
  if (options['no-context-repos'] && options['context-repo']) {
    throw new WorkspaceError('--no-context-repos and --context-repo are mutually exclusive');
  }
  const workspace = discoverWorkspace(context.cwd);
  const state = runtime(workspace);
  try {
    const agent = requirePositional(positionals, 1, 'agent profile');
    const objective = positionals.slice(2).join(' ');
    const intent = jsonIntent(options.intent);
    if (options.port?.length) intent.ports = options.port;
    const run = await state.runs.execute({
      profile: agent,
      objective,
      repo: options.repo,
      contextRepos: options['no-context-repos'] ? 'none' : options['context-repo'],
      intent,
      integrate: options['no-integrate'] ? false : true,
      noIntegrate: Boolean(options['no-integrate']),
    });
    if (run.status === 'COMPLETED') await reclaimIntegratedRun(state, run.id);
    const fresh = state.store.getRun(run.id) ?? run;
    const candidates = state.store.listCandidates({ runId: run.id });
    output({
      run: run.id,
      status: fresh.status,
      primary_repo: fresh.primary_repo,
      candidate: candidates[0]?.id ?? run.candidate?.id ?? '',
      candidate_status: candidates[0]?.status ?? run.candidate?.status ?? '',
    }, options, context);
  } finally {
    closeRuntime(state);
  }
}

function commandRuns(options, context) {
  rejectUnknown(options, ['limit', 'json']);
  const workspace = discoverWorkspace(context.cwd);
  const state = runtime(workspace);
  try {
    const limit = options.limit === undefined ? 30 : Number.parseInt(options.limit, 10);
    if (!Number.isInteger(limit) || limit < 1) throw new WorkspaceError('--limit must be a positive integer');
    const rows = state.store.listRuns({ limit }).map((run) => ({
      run: run.id,
      agent: run.profile,
      primary: run.primary_repo ?? '',
      status: run.status,
      created: run.created_at,
    }));
    output(rows, options, context);
  } finally { closeRuntime(state); }
}

async function declaredRepositoryStatus(repositories) {
  return Promise.all(repositories.map(async (repo) => {
    const base = { name: repo.name, path: repo.path };
    if (!repo.path || !(await pathExists(repo.path))) return { ...base, state: 'missing', dirty: null, branch: null, head: null };
    try {
      const [branch, head, dirty] = await Promise.all([
        currentBranch(repo.path).catch(() => null),
        headCommit(repo.path).catch(() => null),
        isDirty(repo.path).catch(() => null),
      ]);
      if (!head && !branch) return { ...base, state: 'invalid', dirty: null, branch: null, head: null };
      return { ...base, state: 'present', dirty, branch, head: head ? head.slice(0, 12) : null };
    } catch {
      return { ...base, state: 'invalid', dirty: null, branch: null, head: null };
    }
  }));
}

async function commandStatus(options, context) {
  rejectUnknown(options, ['json', 'reconcile']);
  const workspace = discoverWorkspace(context.cwd);
  const state = runtime(workspace);
  try {
    const stale = options.reconcile ? await state.runs.reconcile() : [];
    const allRuns = state.store.listRuns();
    const activeStatuses = new Set(['CREATED', 'PREPARING', 'RUNNING', 'INTEGRATING']);
    const candidates = state.store.listCandidates();
    const topology = loadSystemModel(workspace);
    const repositoryStatus = await declaredRepositoryStatus(workspace.repositories);
    const result = {
      workspace: workspace.config.name,
      root: workspace.root,
      declared: {
        systems: topology.systems,
        layers: topology.layers,
        resources: topology.resources,
        repositories: topology.repositories,
        dependencies: topology.dependencies,
        derived: topology.derived,
        repository_status: repositoryStatus,
      },
      repositories: workspace.repositories.map((repo) => ({ name: repo.name, role: repo.role, path: repo.path })),
      active_runs: allRuns.filter((run) => activeStatuses.has(run.status)),
      pending_candidates: candidates.filter((candidate) => ['PENDING', 'INTEGRATION_FAILED'].includes(candidate.status)),
      active_resources: state.store.listResources({ active: true }),
      reconciled_orphans: stale,
    };
    output(result, options, context);
  } finally { closeRuntime(state); }
}

function inspectRecord(state, identifier) {
  const candidate = state.store.getCandidate(identifier);
  const run = candidate ? state.store.getRun(candidate.run_id) : state.store.getRun(identifier);
  if (!run) throw new WorkspaceError(`Run or candidate not found: ${identifier}`);
  const candidates = candidate ? [candidate] : state.store.listCandidates({ runId: run.id });
  return {
    run,
    repositories: state.store.listRunRepositories(run.id),
    processes: state.store.listProcesses({ runId: run.id }),
    resources: state.store.listResources({ runId: run.id }),
    events: state.store.listEvents({ runId: run.id }),
    candidates,
  };
}

function commandInspect(positionals, options, context) {
  rejectUnknown(options, ['json']);
  const id = requirePositional(positionals, 1, 'run or candidate ID');
  const state = runtime(discoverWorkspace(context.cwd));
  try { output(inspectRecord(state, id), options, context); }
  finally { closeRuntime(state); }
}

async function commandIntegrate(positionals, options, context) {
  rejectUnknown(options, ['json']);
  const id = requirePositional(positionals, 1, 'candidate ID');
  const state = runtime(discoverWorkspace(context.cwd));
  try {
    const candidate = state.store.getCandidate(id);
    if (!candidate) throw new WorkspaceError(`Candidate not found: ${id}`);
    if (candidate.status === 'INTEGRATED') {
      await reclaimIntegratedRun(state, candidate.run_id);
      output(candidate, options, context);
      return;
    }
    const metadata = candidate.metadata_json ?? {};
    const run = state.store.getRun(candidate.run_id);
    if (!run) throw new WorkspaceError(`Run not found for candidate ${id}: ${candidate.run_id}`);
    state.store.recoverIntegrationLock();
    state.store.updateCandidate(id, { status: 'INTEGRATING' });
    state.store.updateRunStatus(run.id, 'INTEGRATING');
    let updated;
    try {
      const integrated = await state.integrator.integrate({
        candidate,
        repoPath: candidate.repo_path ?? metadata.repoPath,
        worktreePath: candidate.worktree_path ?? metadata.worktreePath,
        branch: candidate.branch ?? metadata.branch,
        targetBranch: candidate.target_branch ?? metadata.targetBranch,
      });
      updated = state.store.updateCandidate(id, {
        status: 'INTEGRATED',
        resultCommit: integrated.resultCommit,
        integratedAt: new Date().toISOString(),
        metadata: {
          ...metadata,
          repoPath: integrated.repoPath,
          worktreePath: integrated.worktreePath,
          branch: integrated.branch,
          targetBranch: integrated.targetBranch,
          resultCommit: integrated.resultCommit,
        },
      });
      state.store.updateRunStatus(run.id, 'COMPLETED', { finishedAt: new Date().toISOString() });
      state.store.recordEvent({ runId: run.id, type: 'integration.completed', payload: { candidate: id, resultCommit: integrated.resultCommit } });
      await state.resources.releaseRunResources(run.id);
    } catch (error) {
      state.store.updateCandidate(id, { status: 'INTEGRATION_FAILED' });
      state.store.updateRunStatus(run.id, 'INTEGRATION_FAILED', { error: error.message });
      state.store.recordEvent({ runId: run.id, type: 'integration.failed', payload: { candidate: id, error: error.message } });
      await state.resources.releaseRunResources(run.id);
      throw error;
    }
    await state.knowledge.recordDurableRun(state.store.getRun(run.id), updated);
    await reclaimIntegratedRun(state, run.id);
    output(updated, options, context);
  } finally { closeRuntime(state); }
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

const activeCleanupStatuses = new Set(['CREATED', 'PREPARING', 'RUNNING', 'INTEGRATING']);
const finishedCleanupStatuses = new Set(['COMPLETED', 'FAILED', 'ORPHANED', 'CANCELLED']);

function candidateWorktree(candidate) {
  return candidate.worktree_path ?? candidate.metadata_json?.worktreePath;
}

// Both entry points use the same Git ownership, lock, and commit checks.
async function cleanupRunArtifacts({ store, paths, runId, dryRun, automatic = false }) {
  const removed: Record<string, string>[] = [];
  const preserved: Record<string, string>[] = [];
  const wouldRemove: Record<string, string>[] = [];
  const selectedRun = runId ? store.getRun(runId) : null;
  if (runId && !selectedRun) throw new WorkspaceError(`Run not found: ${runId}`);
  const runs = runId ? [selectedRun] : store.listRuns();
  const candidates = store.listCandidates({ runId });
  const candidatePaths = new Set(candidates.map(candidateWorktree).filter(Boolean));
  const candidateRuns = new Set(candidates.map((candidate) => candidate.run_id));
  const unresolvedRuns = new Set(candidates.filter((candidate) => candidate.status !== 'INTEGRATED').map((candidate) => candidate.run_id));
  const runStatuses = new Map<string, string>(runs.map((run) => [run.id, run.status]));

  async function cleanupWorktree(item, repoPath, expectedCommit, keepIgnored = automatic) {
    try {
      if (!repoPath || !expectedCommit) throw new WorkspaceError('Recorded repository or commit is missing');
      const worktree = item.worktree;
      const entries = await listGitWorktrees(repoPath);
      const entry = entries.find(({ path }) => path === worktree);
      if (!entry) throw new WorkspaceError('Worktree is not registered with its recorded repository');
      if (entry === entries[0] || worktree === repoPath) throw new WorkspaceError('Refusing to remove canonical checkout');
      if (entry.locked) {
        throw new WorkspaceError('Worktree is locked');
      }
      const status = await worktreeStatus(worktree, { includeIgnored: keepIgnored });
      if (status.dirty) {
        throw new WorkspaceError(keepIgnored ? 'Worktree contains changes or ignored files' : 'Worktree contains local changes');
      }
      if (status.head !== expectedCommit) throw new WorkspaceError('Worktree HEAD differs from its recorded commit');
      if (dryRun) wouldRemove.push(item);
      else {
        // Git rechecks that the path is registered, unlocked, and clean.
        await runGit(['worktree', 'remove', '--', worktree], { cwd: repoPath });
        removed.push(item);
      }
    } catch (error) {
      preserved.push({ ...item, reason: error.message });
    }
  }

  for (const candidate of candidates) {
    const worktree = candidateWorktree(candidate);
    if (!worktree || !(await exists(worktree))) continue;
    const item = { candidate: candidate.id, worktree };
    if (candidate.status !== 'INTEGRATED') {
      preserved.push({ ...item, reason: 'unintegrated' });
      continue;
    }
    const status = runStatuses.get(candidate.run_id);
    if (!status || activeCleanupStatuses.has(status)) {
      preserved.push({ ...item, reason: 'run is active or missing' });
      continue;
    }
    await cleanupWorktree(item, candidate.repo_path ?? candidate.metadata_json?.repoPath,
      candidate.result_commit ?? candidate.metadata_json?.resultCommit);
  }

  for (const run of runs) {
    const retain = activeCleanupStatuses.has(run.status) ? 'run is active'
      : unresolvedRuns.has(run.id) || run.status === 'CANDIDATE' || run.status === 'INTEGRATION_FAILED'
        ? 'run has an unresolved candidate' : null;
    await mapRunRepositories(store.listRunRepositories(run.id), async (repository: any) => {
      const worktree = repository.worktree_path;
      if (!worktree || candidatePaths.has(worktree) || !(await exists(worktree))) return;
      const item = { run: run.id, worktree, kind: repository.context ? 'context' : 'primary' };
      if (retain) {
        preserved.push({ ...item, reason: retain });
      } else if (repository.context) {
        await cleanupWorktree(item, repository.path, repository.base_commit);
      } else if (finishedCleanupStatuses.has(run.status) && !run.candidate_id && !candidateRuns.has(run.id)) {
        await cleanupWorktree(item, repository.path, repository.base_commit, true);
      } else {
        preserved.push({ ...item, reason: 'no integrated Candidate owns this worktree' });
      }
    });
    const runDirectory = join(paths.runtimeDir, 'worktrees', run.id);
    const worktree = join(runDirectory, 'workspace-context');
    if (run.context_paths_json?.includes(worktree) && await exists(worktree)) {
      const item = { run: run.id, worktree, kind: 'workspace-context' };
      if (retain) {
        preserved.push({ ...item, reason: retain });
        continue;
      }
      try {
        if (automatic && (!(await lstat(worktree)).isDirectory()
          || await hashContextDirectory(worktree) !== run.snapshot?.context?.sha256)) {
          throw new WorkspaceError('Workspace context differs from its recorded snapshot');
        }
        if (dryRun) wouldRemove.push(item);
        else {
          await rm(worktree, { recursive: true });
          removed.push(item);
        }
      } catch (error) {
        preserved.push({ ...item, reason: error.message });
      }
    }
    if (!dryRun && !retain) {
      try { await rmdir(runDirectory); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) {
          preserved.push({ run: run.id, worktree: runDirectory, reason: error.message });
        }
      }
    }
  }
  return { removed, preserved, ...(dryRun ? { would_remove: wouldRemove } : {}) };
}

async function reclaimIntegratedRun(state, runId) {
  const { store, paths } = state;
  try {
    if (store.getRun(runId)?.status !== 'COMPLETED') return;
    // Retrying integration of a historical Candidate must also respect lineage.
    await access(join(paths.historyDir, 'runs', `${runId}.yaml`));
    const result = await cleanupRunArtifacts({ store, paths, runId, dryRun: false, automatic: true });
    if (result.preserved.length) {
      store.recordEvent({ runId, type: 'cleanup.preserved', payload: result.preserved });
    }
  } catch (error) {
    // The result is already integrated. A cleanup failure must not change it.
    store.recordEvent({ runId, type: 'cleanup.failed', payload: { error: error.message } });
  }
}

async function commandCleanup(positionals, options, context) {
  rejectUnknown(options, ['dry-run', 'run', 'json']);
  if (positionals.length !== 1) throw new WorkspaceError('ws cleanup does not accept positional arguments');
  if (options['dry-run'] !== undefined && options['dry-run'] !== true) {
    throw new WorkspaceError('--dry-run does not accept a value');
  }
  const dryRun = options['dry-run'] === true;
  const workspace = discoverWorkspace(context.cwd);
  const paths = workspacePaths(workspace);
  if (dryRun && !(await exists(paths.databasePath))) {
    if (options.run) throw new WorkspaceError(`Run not found: ${options.run}`);
    output({ orphaned: [], removed: [], preserved: [], would_remove: [] }, options, context);
    return;
  }
  const state = dryRun ? null : runtime(workspace);
  const store = state?.store ?? openStore(workspace, { readonly: true });
  try {
    const orphaned = state && !options.run ? await state.runs.reconcile() : [];
    const result = { orphaned, ...await cleanupRunArtifacts({ store, paths, runId: options.run, dryRun }) };
    const { removed, preserved, would_remove: wouldRemove } = result;
    if (options.json) output(result, options, context);
    else {
      const processed = dryRun ? wouldRemove : removed;
      output(`${dryRun ? 'Would remove' : 'Removed'} ${processed.length} paths. Preserved ${preserved.length} paths.`, options, context);
      if (dryRun || preserved.length) output([
        ...processed.map(({ worktree }) => ({ action: dryRun ? 'would remove' : 'removed', worktree, reason: '' })),
        ...preserved.map(({ worktree, reason }) => ({ action: 'preserved', worktree, reason })),
      ], options, context);
    }
  } finally { store.close(); }
}

async function commandCompose(positionals, options, context) {
  const workspace = discoverWorkspace(context.cwd);
  const action = requirePositional(positionals, 1, 'composition action');
  if (action === 'context') {
    rejectUnknown(options, ['member', 'repo', 'profile', 'allow-read', 'allow-write', 'allow-start', 'task-path', 'shared', 'skill', 'json']);
    if (positionals.length !== 2) throw new WorkspaceError('compose context does not accept positional arguments');
    if (!options.member || !options.repo) throw new WorkspaceError('compose context requires --member and --repo');
    const plan = resolveCompositionContext(workspace, { member: options.member, repository: options.repo, profile: options.profile,
      paths: options['task-path'], shared: options.shared, skills: options.skill,
      grants: { read: options['allow-read'] ?? [], write: Boolean(options['allow-write']), start_agent: Boolean(options['allow-start']) } });
    output(plan, options, context);
    if (!plan.valid) throw new WorkspaceError('Composition context has conflicts');
    return;
  }
  if (action === 'task') {
    const subaction = requirePositional(positionals, 2, 'Task action');
    if (!['validate', 'inspect', 'context', 'run'].includes(subaction)) throw new WorkspaceError(`Unknown composition Task action: ${subaction}`);
    rejectUnknown(options, subaction === 'run' ? ['json', 'step', 'attempt', 'expect-context'] : subaction === 'context' ? ['json', 'step'] : ['json']);
    if (positionals.length !== 4) throw new WorkspaceError('compose task requires one Task file');
    const task = loadCompositionTask(workspace, resolve(context.cwd, positionals[3]));
    if (subaction === 'inspect') return output(inspectCompositionTask(workspace, task), options, context);
    if (subaction === 'context' || subaction === 'run') {
      if (!options.step) throw new WorkspaceError('--step is required');
      const step = task.subtasks.find((item) => item.id === options.step);
      if (!step) throw new WorkspaceError(`Subtask not found: ${options.step}`);
      if (subaction === 'context') {
        const plan = resolveCompositionContext(workspace, { member: step.member, repository: step.repository, profile: step.profile, grants: step.grants, ...step.context });
        output(plan, options, context);
        if (!plan.valid) throw new WorkspaceError('Composition context has conflicts');
        return;
      }
      const result = await dispatchCompositionStep(workspace, task, options.step, { attempt: options.attempt === undefined ? 1 : Number(options.attempt), expectedContextHash: options['expect-context'], runtimeFactory: runtime });
      output(result, options, context);
      if (['FAILED', 'CANCELLED', 'ORPHANED', 'REJECTED', 'INTEGRATION_FAILED'].includes(result.status)) throw new WorkspaceError(`Composition subtask ended with ${result.status}: ${result.error ?? ''}`);
      return;
    }
    const errors: any[] = [];
    for (const step of task.subtasks) {
      try {
        const plan = resolveCompositionContext(workspace, { member: step.member, repository: step.repository, profile: step.profile, grants: step.grants, ...step.context });
        if (plan.workspace_id !== step.workspace_id) errors.push(`${step.id}: workspace identity mismatch`);
        errors.push(...plan.conflicts.map((item) => `${step.id}: ${item.message}`));
      } catch (error) { errors.push(`${step.id}: ${error.message}`); }
    }
    output({ valid: errors.length === 0, task: task.id, plan_sha256: compositionTaskHash(task), errors }, options, context);
    if (errors.length) throw new WorkspaceError('Composition Task validation failed');
    return;
  }
  const limits = { create: 3, add: 4, remove: 3, relocate: 4, list: 2, inspect: 2, validate: 2 };
  if (!Object.hasOwn(limits, action)) throw new WorkspaceError(`Unknown composition action: ${action}`);
  rejectUnknown(options, action === 'add' ? ['json', 'role', 'access'] : ['json']);
  if (positionals.length > limits[action]) throw new WorkspaceError(`Too many arguments for compose ${action}`);
  let result;
  switch (action) {
    case 'create': result = createComposition(workspace, positionals[2]); break;
    case 'add': result = addCompositionMember(workspace,
      requirePositional(positionals, 2, 'member alias'), requirePositional(positionals, 3, 'workspace path'), options); break;
    case 'remove': result = removeCompositionMember(workspace, requirePositional(positionals, 2, 'member alias')); break;
    case 'relocate': result = relocateCompositionMember(workspace,
      requirePositional(positionals, 2, 'member alias'), requirePositional(positionals, 3, 'workspace path')); break;
    case 'list': result = inspectComposition(workspace).members; break;
    case 'inspect': result = inspectComposition(workspace); break;
    case 'validate':
      result = validateComposition(workspace);
      output(result, options, context);
      if (!result.valid) throw new WorkspaceError('Composition validation failed');
      return;
  }
  output(result, options, context);
}

async function commandSkill(positionals, options, context) {
  const workspace = discoverWorkspace(context.cwd);
  switch (positionals[1]) {
    case 'install': {
      rejectUnknown(options, ['ref', 'json']);
      if (positionals.length > 4) throw new WorkspaceError('Too many arguments for skill install');
      const source = resolve(context.cwd, requirePositional(positionals, 2, 'Git checkout path'));
      const skillPath = requirePositional(positionals, 3, 'skill path');
      output(await installWorkspaceSkill(workspace, source, skillPath, options.ref), options, context);
      return;
    }
    case 'propose-global': {
      rejectUnknown(options, ['reason', 'json']);
      if (positionals.length > 3) throw new WorkspaceError('Too many arguments for skill propose-global');
      const skill = requirePositional(positionals, 2, 'workspace skill name');
      output(proposeGlobalSkill(workspace, skill, options.reason), options, context);
      return;
    }
    default: throw new WorkspaceError('Expected skill install or skill propose-global');
  }
}

async function commandMemory(positionals, options, context) {
  const action = positionals[1];
  const workspace = discoverWorkspace(context.cwd);
  if (action === 'prune') {
    rejectUnknown(options, ['json']);
    if (positionals.length > 2) throw new WorkspaceError('Too many arguments for memory prune');
    const store = openStore(workspace);
    try { output({ removed: store.pruneMemoryNotes() }, options, context); }
    finally { store.close(); }
    return;
  }
  if (action !== 'add' && action !== 'list') throw new WorkspaceError('Expected memory add, list, or prune');
  rejectUnknown(options, action === 'add' ? ['repo', 'task', 'ref', 'ttl-hours', 'json'] : ['repo', 'task', 'json']);
  if (!options.repo || !options.task?.trim()) throw new WorkspaceError('--repo and --task are required');
  const repository = workspace.repositories.find((entry) => entry.name === options.repo);
  if (!repository) throw new WorkspaceError(`Repository not found: ${options.repo}`);
  const task = options.task.trim();
  if (action === 'list') {
    if (positionals.length > 2) throw new WorkspaceError('Too many arguments for memory list');
    const store = openStore(workspace);
    try { output(store.listMemoryNotes(repository.name, task), options, context); }
    finally { store.close(); }
    return;
  }

  if (positionals.length > 3) throw new WorkspaceError('Pass the note as one quoted argument');
  const note = requirePositional(positionals, 2, 'note');
  if (!repository.path) throw new WorkspaceError(`Repository is unavailable: ${repository.name}`);
  const cwd = await repositoryRoot(repository.path);
  if (cwd !== repository.path) throw new WorkspaceError(`Repository path is not a Git checkout: ${repository.name}`);
  const { stdout } = await runGit(['rev-parse', '--verify', '--end-of-options', `${options.ref ?? 'HEAD'}^{commit}`], { cwd });
  const store = openStore(workspace);
  try {
    output(store.addMemoryNote({
      repository: repository.name,
      task,
      revision: stdout.trim(),
      note,
      ttlHours: Number(options['ttl-hours'] ?? 24),
    }), options, context);
  } finally {
    store.close();
  }
}

export async function main(argv = [], suppliedContext: any = {}) {
  const context = {
    cwd: suppliedContext.cwd ?? process.cwd(),
    stdout: suppliedContext.stdout ?? process.stdout,
  };
  const { positionals, options } = parseArgs(argv);
  if (options.version) {
    rejectUnknown(options, ['version']);
    context.stdout.write(`${VERSION}\n`);
    return;
  }
  const command = positionals[0];
  if (!command || options.help) {
    context.stdout.write(HELP);
    return;
  }
  switch (command) {
    case 'init': return commandInit(positionals, options, context);
    case 'compose': return commandCompose(positionals, options, context);
    case 'repo': return commandRepo(positionals, options, context);
    case 'discover': return commandDiscover(positionals, options, context);
    case 'dependencies':
    case 'deps': return commandDependencies(positionals, options, context);
    case 'validate': return commandValidate(positionals, options, context);
    case 'generate': return commandGenerate(positionals, options, context);
    case 'skill': return commandSkill(positionals, options, context);
    case 'memory': return commandMemory(positionals, options, context);
    case 'agent': return commandAgent(positionals, options, context);
    case 'run': return commandRun(positionals, options, context);
    case 'runs': return commandRuns(options, context);
    case 'status': return commandStatus(options, context);
    case 'inspect': return commandInspect(positionals, options, context);
    case 'integrate': return commandIntegrate(positionals, options, context);
    case 'cleanup': return commandCleanup(positionals, options, context);
    default: throw new WorkspaceError(`Unknown command: ${command}\n\n${HELP}`);
  }
}
