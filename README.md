# Agentic Engineering Workspace Reference CLI

`ws` is a local-first TypeScript reference implementation of the Agentic
Engineering Workspace patterns. It coordinates bounded coding-agent runs
across one or more Git repositories without turning those repositories into a
monorepo or letting agents write into the human checkout.

The durable `system/` registries provide the architecture-level discovery
surface: systems explain responsibility, layers explain architectural role,
resources describe what exists, and dependencies connect repositories or
modules. They are declaration-only in this version; runtime adapters and
reconciliation remain separate concerns.

The reference convention treats a workspace as a Git control repository. Open
that control repository as the coding agent’s project root. The repositories
it manages are independently Git-managed checkouts below the ignored
`repos/` directory; they are not submodules and they do not share the control
repository’s history.

The implementation deliberately starts small:

- Git worktrees isolate writable runs.
- SQLite coordinates local operational state.
- Markdown and YAML hold durable, reviewable workspace knowledge.
- command adapters invoke local agents; there is no embedded model router.
- candidates are inspected and integrated separately from agent execution.
- external schedulers can repeatedly invoke the same bounded `ws run` command.

Worktrees are workflow isolation, not a security sandbox.

## Requirements

- Node.js 24 or newer
- Git 2.31 or newer
- pnpm 11 or newer
- TypeScript 7 (installed by the workspace as `typescript@7.0.2`)

## Install and create a workspace

```bash
pnpm install
pnpm build
pnpm --filter @agentic-workspace/cli link --global

mkdir /path/to/my-workspace
cd /path/to/my-workspace
ws init
ws repo clone https://github.com/acme/api-service.git \
  --name api --role primary --path repos/api-service
ws repo clone https://github.com/acme/web-client.git \
  --name web --role secondary --path repos/web-client
ws repo add /path/to/a/local-repository --name local --role secondary
ws generate
ws agent add coder --command 'node ./scripts/my-agent.mjs {prompt}'
git add AGENTS.md .agents .workspace .gitignore
git commit -m "Configure agentic workspace"

# Run these commands from the workspace root.
ws repo sync
ws run coder "Fix authentication refresh" --repo api \
  --context-repo web --no-integrate
ws runs
ws status
ws inspect <run-id>
ws integrate <candidate-id>
```

`ws init` creates the Git control-repository layout and durable workspace
metadata. If a workspace is being initialized in a directory that is not yet
Git-managed, the CLI initializes that control repository. `ws repo clone`
materializes a URL-backed repository at `repos/<name>` (or an explicit direct
child such as `--path repos/api-service`) and records its URL and
workspace-relative path. Paths outside `repos/` are rejected. `ws repo add`
registers an existing local checkout; it infers the `origin` URL when one is
available, or accepts an explicit `--url`.

`ws generate` writes the root `AGENTS.md` and workspace-scoped skills under
`.agents/skills/`. These files explain the workspace map, repository
boundaries, `ws` workflow, and the distinction between the interactive driver
and bounded Runs. Review and commit generated guidance along with the control
repository’s manifest.

## Workspace skills and session memory

Install from a Git checkout using a repository-relative skill directory.
Pass a commit or tag to pin the source. The command defaults to the checkout's
`HEAD` and records the resolved commit in the installed package.

```bash
ws skill install ../shared-skills skills/review --ref v1.0
ws skill propose-global review --reason "The checklist also worked in the API and web repositories"
```

Review and commit the installed package under `.agents/skills/`. Workspace
sessions can discover it there. Composed Runs can select it through the
existing skill read grant and explicit selection. A global proposal bundles a
snapshot and its provenance under `.workspace/proposals/skills/`. Review the
bundled instructions and scripts for workspace-specific paths and assumptions
before installing the skill in your agent's global directory.

Use a shared task ID in the repository's handoff to exchange short notes
between sessions on the same workspace checkout.

```bash
ws memory add "Try the fixture with the API running." --repo api --task contract-test
ws memory list --repo api --task contract-test
ws memory prune
```

Notes record a Git revision. They default to the registered checkout's
`HEAD`, or pass `--ref` to record the commit used by a particular Run. Notes
are stored in the local SQLite database. They expire after 24 hours by
default, and `--ttl-hours` accepts 1 through 168 hours. Expired notes are
hidden from listings and `ws memory prune` removes their records. Record
lasting decisions and evidence in the handoff.

## Monorepo layout

The implementation is a pnpm monorepo with explicit package boundaries:

```text
packages/
├── core/  # workspace model, store, orchestration, and provider seams
└── cli/   # argument parsing, output, command dispatch, and ws binary
```

A Run checks out its mutation target and any explicitly selected context
repositories. Use repeatable `--context-repo` options to select specific
peers. Existing profiles can still set `context_scope.repositories` to a list,
`all`, or `none`. Pass `--no-context-repos` to skip repository context even
when a profile defaults to it. Shared workspace context is available separately.

After successful integration and history recording, the CLI removes clean
worktrees at their recorded commits and the unchanged shared context snapshot.
Pending Candidates and failed Runs retain their worktrees for review or
recovery. Automatic cleanup preserves ignored files, so a build that writes
inside a worktree can leave it behind. Use `ws cleanup --dry-run [--run <id>]`
to review older or preserved artifacts. Explicit cleanup can remove ignored
outputs from eligible integrated or context worktrees, so review those paths
before applying it. Cleanup preserves locks, local changes, and unexpected
commits. Run records, Candidate commits, and logs remain available.

### Benchmark worktrees

Run the benchmark from the reference repository root after installing its
dependencies. It requires Python 3, Node, Git and `du`. The command builds the
current checkout and emits one JSON record per case.

```bash
pnpm bench:worktrees
pnpm bench:worktrees --quick --verify
pnpm bench:worktrees --output /tmp/ws-worktrees-current.jsonl
```

The full run uses 1,000 tracked files per repo, one warm-up, seven timed
integrations, and a separate traced Run per case. The fixture agent writes one
file. The report includes raw samples, median latency, Git invocations,
worktrees created per Run, and Git-registered worktrees and disk usage retained
after the warm-up and timed Runs. Reports include toolchain versions and the
checkout HEAD where available. Fixtures use temporary repositories and isolated Git
configuration. `--quick --verify` is a smoke check with smaller fixtures and
one timed Run per case. It checks worktree creation and retention counts.

Compare two already-built checkouts on the same machine by passing their CLI
entrypoints in baseline-first order. `--output` saves a new JSON Lines file
alongside stdout. Use a fresh filename for each report.

```bash
python3 scripts/benchmark-worktrees.py \
  /path/to/baseline/packages/cli/bin/ws.js \
  packages/cli/bin/ws.js --output /tmp/ws-worktrees-comparison.jsonl
```

Keep both checkouts and the temporary fixtures on comparable filesystems and
minimize other activity while measuring latency. Use the recorded worktree
counts for automated regression checks. Use repeated timing samples to
evaluate latency changes.

Use `pnpm check` for the TypeScript 7 build and all unit/integration tests, or
`pnpm test:coverage` to include Node's source coverage report. The executable
for a repository checkout is `packages/cli/bin/ws.js` after `pnpm build`.

`ws run` is synchronous, which makes it useful from a terminal, cron,
`systemd`, or another scheduler. Independent invocations can run concurrently;
each receives a separate Run ID, branch, worktree, process record, and allocated
ports.

## Commands

```text
  ws init [directory] [--name <name>]
  ws repo add <path> [--name <name>] [--role <role>] [--url <url>]
  ws repo clone <url> [--name <name>] [--role <role>] [--path <repos/name>]
  ws repo declare <git-url> [--name <name>] [--role <role>]
  ws repo bind <name> <checkout> [--json]
  ws repo worktrees <name> [--json]
  ws repo worktree <name> --branch <new-branch> [--base <ref>] [--path <repos/name>] [--json]
  ws repo sync [name]
  ws repo list
  ws discover [--system <id>] [--layer <id>] [--kind <kind>] [--json]
  ws dependencies [--repository <name>] [--module <path>] [--direction incoming|outgoing|both] [--kind <kind>] [--json]
  ws validate [--json]
  ws generate
  ws agent add <name> [--command <command>] [--concurrency allow|forbid]
ws run <agent> [objective] [--repo <name>] [--context-repo <name> ... | --no-context-repos]
       [--intent <json>] [--port <ENV_NAME> ...] [--integrate|--no-integrate]
ws runs [--limit <n>]
ws status [--reconcile]
ws inspect <run-or-candidate-id>
ws integrate <candidate-id>
ws cleanup
```

Most read commands support `--json` for scripts.

## Workspace files

The control repository created by `ws init` has this shape:

```text
AGENTS.md                         # generated driver-agent instructions
.agents/
└── skills/                       # generated workspace skills
.gitignore                        # includes repos/ and runtime state
.workspace/
├── workspace.yaml
├── context/
│   ├── architecture.md
│   ├── conventions.md
│   └── policies.md
├── agents/
├── history/runs/
├── proposals/
├── runtime/
│   ├── workspace.db
│   ├── worktrees/
│   └── logs/
└── .gitignore
system/
├── systems.yaml                 # responsibility/product boundaries
├── layers.yaml                  # architectural roles
├── resources.yaml               # repos, services, skills, jobs, and other resources
├── repos.yaml                   # repository manifest-to-resource mappings
└── dependencies.yaml            # reviewed repository/module dependency edges
repos/                            # ignored; independent Git repositories
├── api-service/.git/
├── web-client/.git/
└── ...
```

`ws discover` queries declared resources by system, layer, or kind. `ws
dependencies` queries declared repository/module edges and can filter by
direction, repository, module, or dependency kind. `ws validate` checks
registry structure, references, repository manifest names, dependency
endpoints, and local path safety without opening SQLite or mutating runtime
state. Older
workspaces with no `system/` registries derive repository resources from
`.workspace/workspace.yaml` until registries are added.

Dependencies are explicit reviewed relationships, not inferred package-manager
metadata or semantic search. An endpoint names a registered repository and may
include a repository-relative module path:

```yaml
version: 1
dependencies:
  - id: cli-imports-core
    from: { repository: reference, module: packages/cli }
    to: { repository: reference, module: packages/core }
    kind: imports
    required: true
```

The manifest, context, generated guidance, skills, profiles, history
summaries, and proposals are durable and Git-friendly. The `repos/` directory
is intentionally ignored by the control repository; each checkout remains
owned by its own Git repository. The `.workspace/runtime/` directory is also
ignored and disposable. Losing runtime state loses local coordination history,
never the Git commits that contain candidate work.

A repository entry is portable because it records both a workspace-relative
path and its Git URL:

```yaml
repositories:
  - name: api
    path: repos/api-service
    url: https://github.com/acme/api-service.git
    role: primary
    context: true
  - name: web
    path: repos/web-client
    url: https://github.com/acme/web-client.git
    role: secondary
    context: true
```

### Share a checkout across local workspaces

Declare a repository to add it to workspace discovery without cloning.
Bind one workspace to an existing clone, and let the other reuse it.

```sh
# From workspace A
ws repo declare git@github.com:acme/api.git --name api
ws repo bind api ~/dev/api

# From workspace B
ws repo declare git@github.com:acme/api.git --name api
ws repo sync api
ws repo worktrees api
```

`ws repo sync` keeps an available checkout in place. For a missing checkout it
reuses the main checkout of one registered Git repository with the exact
declared origin URL. If multiple clones match, choose one with `ws repo bind`.
If no match is available, sync clones into the workspace. Run sync in an older
workspace to record its existing checkout for reuse.

The local registry lives in `$XDG_STATE_HOME/ws` or
`~/.local/state/ws`. Set `WS_LOCAL_STATE_DIR` to choose a different state
directory. Local bindings take precedence over manifest paths without adding
machine-specific paths to the manifest. If a bound checkout moves or becomes
unavailable, use `ws repo bind` to point the workspace at its new location.

Workspaces that reference the same checkout see the same working files and
branch. Create a linked worktree when a workspace needs its own files and
branch. The command creates a new branch, defaults to the source checkout's
`HEAD`, and binds the new checkout to the current workspace.

```sh
ws repo worktree api --branch workspace-b/api --base main
ws repo worktrees api
```

`ws repo worktrees` reads Git's worktree inventory and shows which workspaces are
registered at each path. It creates no checkout. A bounded Run still gets its
own writable worktree and creates detached worktrees for context repositories
explicitly selected for that Run. Workspace edit checkouts are outside Run
cleanup. Candidate integrations across linked checkouts share a lock in the
Git common directory. If the lock is busy, the Candidate can be retried with
`ws integrate`.

## The two agent contexts

There are two deliberate working contexts:

1. The interactive driver agent starts with its current directory at the
   control-repository root. It reads the generated `AGENTS.md` and
   `.agents/skills/`, edits durable workspace configuration or documentation,
   and invokes `ws repo ...`, `ws generate`, and bounded `ws run` commands.
2. A bounded Run agent is launched by `ws run` in an isolated Git worktree of
   the selected mutation repository under `.workspace/runtime/worktrees/`.
   It receives the selected repository context, changes only its mutation
   repository, and returns a Candidate for validation and integration.

The driver’s root checkout and the managed repositories’ canonical checkouts
remain separate. A bounded Run does not edit the control repository or a
context-only repository. This lets the coding agent operate from one project
root while preserving the repository-level ownership and review boundaries.

## Agent command profiles

An agent profile is a YAML file under `.workspace/agents`. Commands are parsed
as argument arrays, not evaluated by a shell. Placeholders let a provider
receive explicit inputs:

```yaml
name: coder
provider: command
command:
  - codex
  - exec
  - --cwd
  - "{worktree}"
  - "{prompt}"
concurrency: allow
validation:
  - npm test
ports:
  - PORT
```

Supported placeholders are `{prompt}`, `{instructions}`, `{worktree}`,
`{workspace}`, and `{context}`. Context repository paths and allocated ports
are also injected as environment variables. `ws agent add codex` uses the
non-interactive `codex exec --ephemeral` adapter by default; other commands can
be supplied explicitly with `--command`.

## Safety defaults

- A run records repository revisions before invoking an agent.
- Only the primary worktree can produce a Candidate. Selected context worktrees are detached and checked for changes.
- Canonical checkouts with uncommitted changes are never integrated into.
- Integration is serialized and remains separate from execution.
- Failed integration preserves the candidate branch and worktree.
- Cleanup removes only integrated/completed artifacts proven safe to remove.
- Orphan recovery releases dead runtime resources but preserves candidate work.

V1 does not provide remote execution, atomic multi-repository integration,
hard sandboxing, a scheduler, a CI service, or distributed coordination. Those
are explicit provider extension points rather than hidden promises.

## Composing existing workspaces

`ws compose` references independently owned workspaces without importing their
repositories, instructions or skills. Members retain their IDs and standalone
workflows. See the [assessment and phased plan](docs/composable-workspaces.md),
[ADR](docs/adr-001-composable-workspaces.md), and
[dashboard / Rust companion / ESP32 example](docs/composable-workspaces-example.md).
The feature supports membership, scoped context explanation and explicit
caller-owned subtask dispatch through isolated member Runs. See the
[execution contract](docs/composable-workspaces-execution.md) for grants,
integration gates, explicit retries and recovery.
