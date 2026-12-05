#!/usr/bin/env python3
"""Release gate for agpt-dash.

Machine checks prove the repo builds and serves. They say nothing about
whether the page renders correctly, whether the data behind it looks sane,
or whether you understand what you are shipping. That part is not
automatable, so `release` refuses to print READY until a human explicitly
confirms the manual checks.

This script only verifies. It never touches the network, never writes to
the repo, never restarts the live service.

Usage:
    python3 tools/release_gate.py check     # machine checks only
    python3 tools/release_gate.py release   # machine checks + human gate
"""
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SUMS = ROOT / "tools" / "assets.sha256"  # manifest lives under tools/; webassets/ is byte-frozen

STATIC_REF_RE = re.compile(r'''(?:src|href)\s*=\s*["']([^"']+)["']''')
LOCAL_PREFIXES = ("/js/", "/css/", "/webassets/")


class Check:
    def __init__(self) -> None:
        self.failures: list[str] = []
        self.notes: list[str] = []

    def run(self, label: str, fn):
        try:
            detail = fn()
        except CheckFailed as exc:
            self.failures.append(f"{label}: {exc}")
            print(f"  FAIL  {label}: {exc}")
            return
        except Exception as exc:  # a broken check is a failed check, never a pass
            self.failures.append(f"{label}: {exc!r}")
            print(f"  FAIL  {label}: {exc!r}")
            return
        print(f"  ok    {label}{(' — ' + detail) if detail else ''}")


class CheckFailed(Exception):
    pass


def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    return subprocess.run(cmd, cwd=ROOT, env=env, capture_output=True, text=True)


def check_python_compile():
    targets = [str(p) for p in ROOT.glob("*.py")] + [str(p) for p in (ROOT / "tests").glob("*.py")]
    targets += [str(p) for p in (ROOT / "tools").glob("*.py")]
    proc = _run([sys.executable, "-m", "py_compile", *targets])
    if proc.returncode != 0:
        raise CheckFailed(proc.stderr.strip() or "py_compile failed")
    return f"{len(targets)} file(s)"


def check_unittest():
    proc = _run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"])
    tail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or [""]
    if proc.returncode != 0:
        raise CheckFailed(tail[0] or "unittest failed")
    return tail[0]


def _js_files() -> list[Path]:
    return sorted((ROOT / "js").glob("*.js"))


def check_node_syntax():
    files = _js_files()
    if not files:
        raise CheckFailed("no js files found")
    probe = _run(["node", "--version"])
    if probe.returncode != 0:
        raise CheckFailed("node not on PATH; cannot validate js")
    for f in files:
        proc = _run(["node", "--check", str(f)])
        if proc.returncode != 0:
            raise CheckFailed(f"{f.relative_to(ROOT)}: {proc.stderr.strip()}")
    return f"{len(files)} file(s) via {probe.stdout.strip()}"


def check_pinned_assets():
    if not SUMS.is_file():
        raise CheckFailed("tools/assets.sha256 missing")
    expected: dict[str, str] = {}
    for line in SUMS.read_text().splitlines():
        line = line.strip()
        if not line:
            continue
        digest, _, rel = line.partition("  ")
        if not rel:
            raise CheckFailed(f"malformed SUMS line: {line!r}")
        expected[rel.strip()] = digest.strip()
    if not expected:
        raise CheckFailed("tools/assets.sha256 is empty")
    problems = []
    for rel, digest in sorted(expected.items()):
        path = ROOT / rel
        if not path.is_file():
            problems.append(f"missing {rel}")
            continue
        actual = hashlib.sha256(path.read_bytes()).hexdigest()
        if actual != digest:
            problems.append(f"modified {rel}")
    actual_assets = {str(p.relative_to(ROOT)) for p in (ROOT / "webassets").iterdir() if p.is_file()}
    unlisted = actual_assets - set(expected) - {SUMS.name}
    if unlisted:
        problems.append("unpinned asset(s): " + ", ".join(sorted(unlisted)))
    if problems:
        raise CheckFailed("; ".join(problems))
    return f"{len(expected)} pinned asset(s) match"


def check_referenced_assets_exist():
    html = (ROOT / "index.html").read_text()
    missing = []
    refs = 0
    for ref in STATIC_REF_RE.findall(html):
        path = ref.split("?", 1)[0].split("#", 1)[0]
        if not path.startswith(LOCAL_PREFIXES):
            continue
        refs += 1
        if not (ROOT / path.lstrip("/")).is_file():
            missing.append(path)
    for rel in ("js/app.js", "js/charts.js", "js/format.js"):
        src = (ROOT / rel).read_text()
        for ref in re.findall(r'''["'](/(?:js|css|webassets)/[^"'?]+)["']''', src):
            refs += 1
            if not (ROOT / ref.lstrip("/")).is_file():
                missing.append(f"{rel} -> {ref}")
    if missing:
        raise CheckFailed("missing referenced asset(s): " + ", ".join(sorted(set(missing))))
    return f"{refs} reference(s) resolve"


def check_git_clean():
    proc = _run(["git", "status", "--porcelain=v1"])
    if proc.returncode != 0:
        raise CheckFailed("git status failed: " + proc.stderr.strip())
    dirty = [ln for ln in proc.stdout.splitlines() if ln.strip()]
    if dirty:
        raise CheckFailed(f"working tree not clean ({len(dirty)} change(s)): " + "; ".join(dirty))
    branch = _run(["git", "rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    head = _run(["git", "rev-parse", "--short", "HEAD"]).stdout.strip()
    return f"clean on {branch}@{head}"


MACHINE_CHECKS = [
    ("python compile", check_python_compile),
    ("unittest suite", check_unittest),
    ("js syntax (node --check)", check_node_syntax),
    ("pinned vendored assets", check_pinned_assets),
    ("referenced assets exist", check_referenced_assets_exist),
    ("clean working tree", check_git_clean),
]


def run_machine_checks() -> tuple[bool, "Check"]:
    check = Check()
    for label, fn in MACHINE_CHECKS:
        check.run(label, fn)
    return not check.failures, check


import hashlib
import time

MANUAL_ITEMS = [
    ("ui", "UI sanity — load the dashboard in a browser and confirm it looks right: charts render, no blank panels, no overlapping text, controls (refresh, metric/axis toggles, period selector) respond."),
    ("telemetry", "Telemetry sanity — the values shown are plausible: chains listed, loss/tps/mfu in expected ranges, timestamps fresh (cache_age_seconds small / 'fresh'), no N/A floods or obvious stale/zero rows you cannot explain."),
    ("deployment", "Deployment picture — state which machine you are shipping to and how the change reaches it, and know it: (a) mbph: launchd label sh.samf.agpt-dash runs `python3 server.py --port 8720` with WorkingDirectory /Users/sam/agpt-dash against the live tree; a code change only goes live after `launchctl kickstart -k gui/$(id -u)/sh.samf.agpt-dash` or a manual restart, and this gate does NOT do it. (b) mbpr: served by a separate manual process on 127.0.0.1:8721 (not launchd), not touched by this gate; it needs its own sync/restart on that host. (c) The live Aurora backbone comes from aurora-uan-0012:8712 over the SSH tunnel — repo changes here do not change telemetry. Confirm which of these you are shipping and that its restart is your call."),
]


def _fresh_token() -> str:
    seed = f"{time.time_ns()}:{os.getpid()}:{ROOT}"
    return hashlib.sha256(seed.encode()).hexdigest()[:8]


def human_gate(summary: list[str]) -> bool:
    if not sys.stdin.isatty():
        print("\nHARD FAIL: release gate requires an interactive terminal.")
        print("The human checklist cannot be answered non-interactively, and it will not be bypassed.")
        return False
    print("\nHUMAN GATE — what you are signing off on:\n")
    for line in summary:
        print(f"    {line}")
    print("\nAnswer each item yourself. Blank or anything other than 'yes' fails the gate.\n")
    ok = True
    for key, prompt in MANUAL_ITEMS:
        print(f"[{key}] {prompt}")
        answer = input("    Confirm ('yes' to pass): ").strip().lower()
        if answer == "yes":
            print(f"  ok    {key}\n")
        else:
            print(f"  FAIL  {key}\n")
            ok = False
    if not ok:
        return False
    token = _fresh_token()
    print("Final confirmation — this token is generated per run; a copied or remembered answer will not match.")
    print(f"Type exactly:  SHIP {token}")
    typed = input("    > ").strip()
    if typed != f"SHIP {token}":
        print(f"  FAIL  token not confirmed (got: {typed!r})")
        return False
    print("  ok    token confirmed")
    return True



def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("check", "release"))
    args = parser.parse_args()

    print(f"agpt-dash release gate — {args.command}\nroot: {ROOT}\n")
    print("Machine checks:")
    ok, _ = run_machine_checks()

    if not ok:
        print("\nNOT READY — machine checks failed. Fix them; nothing is released.")
        return 1
    print("\nMachine checks: all passed.")
    summary = [
        f"repo: {ROOT}",
        "machine checks: python compile, unittest, js syntax, pinned vendored assets, referenced assets, clean git tree",
        "what this does NOT mean: the live service is unchanged by this script.",
        "mbph: sh.samf.agpt-dash keeps serving this tree on 127.0.0.1:8720 until you restart it yourself (launchctl kickstart -k gui/$(id -u)/sh.samf.agpt-dash).",
        "mbpr: :8721 is a separate manual process; this gate neither checks nor restarts it.",
        "telemetry: comes from aurora-uan-0012:8712 via the SSH tunnel; repo edits here do not change it.",
    ]
    if args.command == "check":
        print("(human gate not run; run 'python3 tools/release_gate.py release' from a terminal before calling a build ready.)")
        return 0

    if not human_gate(summary):
        print("\nNOT READY — human gate not satisfied. Do not ship this build.")
        return 1
    print("\nREADY — machine checks passed and the human gate was satisfied.")
    print("Nothing was deployed or restarted by this script. That remains your call.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
