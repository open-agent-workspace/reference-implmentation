"""Measure integrated Run overhead in disposable Git fixtures."""

import argparse
from contextlib import nullcontext
import json
import os
from pathlib import Path
import platform
import statistics
import subprocess
import sys
import tempfile
import time


DEFAULT_CLI = Path(__file__).resolve().parents[1] / "packages/cli/bin/ws.js"
CASES = (
    ("single repo", 0, "default"),
    ("8 peers, default", 8, "default"),
    ("8 peers, one selected", 8, "one"),
    ("8 peers, all selected", 8, "all"),
)
EXPECTED_WORKTREES = {"default": 1, "one": 2, "all": 9}
AGENT_COMMAND = (
    'node -e "require(\'fs\').writeFileSync(\'result.txt\',process.env.WS_PROMPT)"'
)


def command(cwd, env, *args):
    result = subprocess.run(args, cwd=cwd, env=env, text=True, capture_output=True)
    if result.returncode:
        detail = result.stderr.strip() or result.stdout.strip()
        raise RuntimeError(f"{args[0]} {args[1:]} exited {result.returncode} in {cwd}\n{detail}")
    return result.stdout.strip()


def fixture_environment():
    # Inherited signing, hooks, repo overrides and tracing would affect fixtures
    # or timing. Keep the host toolchain on PATH.
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    return {**env, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull}


def run_fixture(root, env, cli, options, objective):
    result = json.loads(command(root, env, cli, "run", "fixture", objective,
                                "--repo", "app", "--json", *options))
    if result.get("status") != "COMPLETED" or result.get("candidate_status") != "INTEGRATED":
        raise RuntimeError(f"Fixture Run did not integrate. Result: {result}")


def linked_worktree_count(repo, env):
    records = command(repo, env, "git", "worktree", "list", "--porcelain", "-z")
    # Each fixture repository starts with one canonical checkout.
    return sum(field.startswith("worktree ") for field in records.split("\0")) - 1


def benchmark(cli, label, context_count, selection, iterations, files_per_directory, env):
    with tempfile.TemporaryDirectory(prefix="ws-bench-") as directory:
        root = Path(directory)
        command(root, env, cli, "init")
        repositories = []
        for i in range(context_count + 1):
            name = "app" if i == 0 else f"peer-{i}"
            repo = root / "repos" / name
            repo.mkdir(parents=True)
            repositories.append(repo)
            command(repo, env, "git", "init", "-q", "-b", "main")
            command(repo, env, "git", "config", "user.name", "Benchmark")
            command(repo, env, "git", "config", "user.email", "benchmark@localhost")
            for category in range(8):
                source = repo / str(category)
                source.mkdir()
                for seq in range(files_per_directory):
                    (source / f"{seq}.txt").write_text(f"{name}/{category}/{seq}\n" * 64, encoding="utf-8")
            command(repo, env, "git", "add", ".")
            command(repo, env, "git", "commit", "-qm", "fixture")
            command(root, env, cli, "repo", "add", str(repo), "--name", name,
                    "--role", "primary" if i == 0 else "secondary")
        command(root, env, cli, "agent", "add", "fixture", "--command", AGENT_COMMAND)
        options = []
        selected_count = {"default": 0, "one": 1, "all": context_count}[selection]
        for i in range(1, selected_count + 1):
            options.extend(("--context-repo", f"peer-{i}"))

        durations = []
        for i in range(iterations + 1):
            objective = f"benchmark-{i}"
            start = time.perf_counter()
            run_fixture(root, env, cli, options, objective)
            duration = 1000 * (time.perf_counter() - start)
            if (root / "repos/app/result.txt").read_text(encoding="utf-8") != objective:
                raise RuntimeError("Fixture output did not match the Run objective.")
            if i:
                durations.append(duration)

        worktrees = root / ".workspace/runtime/worktrees"
        retained = sum(linked_worktree_count(repo, env) for repo in repositories)
        disk = int(command(root, env, "du", "-sk", str(worktrees)).split()[0]) if worktrees.exists() else 0
        trace = root / "git.jsonl"
        run_fixture(root, {**env, "GIT_TRACE2_EVENT": str(trace)}, cli, options, "trace")
        with trace.open(encoding="utf-8") as events:
            invocations = []
            for line in events:
                event = json.loads(line)
                if event["event"] == "start" and "/" not in event["sid"]:
                    invocations.append(event["argv"])
        return dict(
            case=label, iterations=iterations, warmups=1, files_per_repo=8 * files_per_directory,
            samples_ms=[round(value, 2) for value in durations],
            median_ms=round(statistics.median(durations), 2),
            retained_worktrees=retained, retained_kib=disk, git_calls=len(invocations),
            created_worktrees=sum(argv[1:3] == ["worktree", "add"] for argv in invocations),
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=lambda value: Path(value).resolve(), nargs="*",
                        help="built ws entrypoints in baseline-first order (default: this checkout)")
    parser.add_argument("--iterations", type=int, help="timed Runs per case (default: 7, or 1 with --quick)")
    parser.add_argument("--quick", action="store_true", help="use 16 tracked files per repo instead of 1,000")
    parser.add_argument("--output", type=Path, help="also save JSON Lines to a new file")
    parser.add_argument("--verify", action="store_true", help="fail on unexpected worktree counts for current builds")
    args = parser.parse_args()
    if args.iterations is not None and args.iterations < 1:
        parser.error("--iterations must be positive")
    iterations = args.iterations if args.iterations is not None else (1 if args.quick else 7)
    env = fixture_environment()
    cwd = Path.cwd()
    versions = {
        "node": command(cwd, env, "node", "--version"),
        "git": command(cwd, env, "git", "--version"),
        "platform": platform.platform(),
    }
    clis = args.cli or [DEFAULT_CLI]
    metadata_by_cli = {}
    for cli in clis:
        if not cli.is_file() or not os.access(cli, os.X_OK):
            parser.error(f"{cli} is not executable. Build its checkout with pnpm build.")
        metadata = {"ws_version": command(cwd, env, str(cli), "--version")}
        if cli.parts[-4:] == ("packages", "cli", "bin", "ws.js"):
            checkout = cli.parents[3]
            if (checkout / ".git").exists():
                metadata["checkout_head"] = command(checkout, env, "git", "rev-parse", "HEAD")
        metadata_by_cli[cli] = metadata

    failures = []
    with args.output.open("x", encoding="utf-8") if args.output else nullcontext() as report:
        for label, context_count, selection in CASES:
            for cli in clis:
                try:
                    result = benchmark(str(cli), label, context_count, selection, iterations,
                                       2 if args.quick else 125, env)
                except (RuntimeError, ValueError, OSError) as error:
                    raise RuntimeError(f"Benchmark failed for {label} with {cli}\n{error}") from error
                record = json.dumps(dict(cli=str(cli), environment=versions, **metadata_by_cli[cli], **result))
                print(record, flush=True)
                if report:
                    print(record, file=report, flush=True)
                expected = EXPECTED_WORKTREES[selection]
                if args.verify and (result["created_worktrees"] != expected or result["retained_worktrees"] != 0):
                    failures.append(f"{cli} ({label}) created {result['created_worktrees']} worktrees and retained "
                                    f"{result['retained_worktrees']}. Expected {expected} created and none retained.")
    for failure in failures:
        print(failure, file=sys.stderr)
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
