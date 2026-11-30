"""Measure cyclic Run overhead using disposable Git fixtures and a local command agent."""

import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
import time

def cmd(cwd, *args, env=None):
    return subprocess.check_output(args, cwd=cwd, env=env, text=True, stderr=subprocess.PIPE)

def git(cwd, *args):
    return cmd(cwd, "git", *args)

def benchmark(cli, label, context_count, selection, iterations):
    with tempfile.TemporaryDirectory(prefix="ws-bench-") as directory:
        root = Path(directory)
        cmd(root, cli, "init")
        for i in range(context_count + 1):
            name = "app" if i == 0 else f"peer-{i}"
            repo = root / "repos" / name
            repo.mkdir(parents=True, exist_ok=True)
            git(repo, "init", "-q", "-b", "main")
            git(repo, "config", "user.name", "Benchmark")
            git(repo, "config", "user.email", "benchmark@localhost")
            for category in range(8):
                source = repo / str(category)
                source.mkdir()
                for seq in range(125):
                    (source / f"{seq}.txt").write_text(f"{name}/{category}/{seq}\n" * 64)
            git(repo, "add", ".")
            git(repo, "commit", "-qm", "fixture")
            cmd(root, cli, "repo", "add", str(repo), "--name", name,
                "--role", "primary" if i == 0 else "secondary")
        cmd(root, cli, "agent", "add", "fixture", "--command", 'node -e "require(\'fs\').writeFileSync(\'result.txt\',process.env.WS_PROMPT)"')
        if selection == "all":
            profile = root / ".workspace/agents/fixture.yaml"
            source = profile.read_text()
            if "context_scope:" not in source:
                profile.write_text(source + "context_scope:\n  repositories: all\n")
        arguments = [cli, "run", "fixture", "benchmark", "--repo", "app", "--json"]
        if selection == "one":
            arguments += ["--context-repo", "peer-1"]
        durations = []
        for i in range(iterations + 1):
            arguments[3] = f"benchmark-{i}"
            start = time.perf_counter()
            result = json.loads(cmd(root, *arguments))
            duration = 1000 * (time.perf_counter() - start)
            assert result["status"] == "COMPLETED", result
            if i:
                durations.append(duration)
        path = root / ".workspace/runtime/worktrees"
        retained = sum(1 for _ in path.glob("*/*/.git"))
        disk = int(cmd(root, "du", "-sk", str(path)).split()[0])
        trace = root / "git.jsonl"
        arguments[3] = "trace"
        result = json.loads(cmd(root, *arguments, env={**os.environ, "GIT_TRACE2_EVENT": str(trace)}))
        events = [json.loads(line) for line in trace.read_text().splitlines()]
        invocations = [event["argv"] for event in events if event["event"] == "start" and "/" not in event["sid"]]
        return dict(case=label, iterations=iterations, samples_ms=[round(v, 2) for v in durations],
                    median_ms=round(statistics.median(durations), 2), retained_worktrees=retained, retained_kib=disk,
                    git_calls=len(invocations), created_worktrees=sum(a[1:3] == ["worktree", "add"] for a in invocations))

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cli", type=lambda value: str(Path(value).resolve()), nargs="+",
                        help="Path(s) to built ws entrypoints")
    parser.add_argument("--iterations", type=int, default=9)
    args = parser.parse_args()
    if args.iterations < 1:
        parser.error("--iterations must be positive")
    setups = [
        ("single repo", 0, "default"),
        ("8 peers, default", 8, "default"),
        ("8 peers, one selected", 8, "one"),
        ("8 peers, all selected", 8, "all"),
    ]
    for setup in setups:
        for cli in args.cli:
            print(json.dumps(dict(cli=cli, **benchmark(cli, *setup, args.iterations))), flush=True)
