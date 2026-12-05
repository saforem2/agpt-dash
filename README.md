# agpt-dash

Independent RL training dashboard, separate repo from torchtitan.

- Fetches `prod_dash_web` via SSH tunnel (`AGPT_UPSTREAM`, default `http://127.0.0.1:8712/api/backbone`)
- Loads and serves `~/.agpt-dash/cache.json` immediately after restarts
- Refreshes Aurora once in the background (not once per browser request), using HTTP validators when available
- Keeps serving the last-known-good snapshot if Aurora or the tunnel is unavailable
- Multi-view overview, training metrics, evaluation benchmarks, and diagnostics
- Selectable focus metrics, step/token axes, log scale, outlier clipping, and per-chain visibility
- Operational chain board, latest evaluation score table, resizable/rearrangeable metric and eval charts (drag the grip, corner-resize; layout persists per browser)
- Lightweight status polling avoids re-downloading and redrawing unchanged telemetry
- Persistent light/dark theme and responsive desktop/mobile layouts
- Localhost-only bound (`127.0.0.1`) with no auth; override via `PD_WEB_ALLOW_PUBLIC` not applied here (set `AGPT_HOST` explicitly if needed)
- Stdlib Python server; charts via vendored ECharts (Apache-2.0), layout via vendored GridStack (MIT)

Run:
```bash
# Ensure the tunnel to the login node running prod_dash_web is open first.
# The node must be explicit because 127.0.0.1 is local to each Aurora UAN:
# ssh -J aurora -L 8712:127.0.0.1:8712 foremans@aurora-uan-0012
python3 server.py --port 8720
```

Config via env:
- `AGPT_UPSTREAM` (default prod_dash on tunnel port 8712)
- `AGPT_HOST` / `AGPT_PORT`
- `AGPT_CACHE_FILE` (default `~/.agpt-dash/cache.json`)
- `AGPT_REFRESH_SECONDS` (default `20`)
- `AGPT_STALE_SECONDS` (default `90`)

Test:
```bash
python3 -m unittest discover -s tests -v
```
## Release gate

`tools/release_gate.py` decides whether a build may be called ready. It never
commits, pushes, restarts the service, or touches the network.

```bash
python3 tools/release_gate.py check     # machine checks only
python3 tools/release_gate.py release   # machine checks + interactive human gate
```

`check` runs: python compile, `python3 -m unittest`, `node --check` on every
`js/*.js`, a SHA-256 pin of every vendored file under `webassets/` (manifest:
`tools/assets.sha256`; the gate never writes it), existence of referenced
assets, and a clean `git status --porcelain`. Any failure exits non-zero.

`webassets/` is a frozen input: vendored ECharts and GridStack bytes are pinned
and must never be reformatted, minified again, or rewritten by tooling. If one
ever changes by hand, update `tools/assets.sha256` in the same commit and say
why.

`machine checks` cannot see whether the page looks right or the telemetry is
plausible. `release` therefore stops on a human gate: three confirmations
(UI, telemetry, deployment) followed by a per-run token you must read off the
screen and retype. Nothing is saved, so it cannot be satisfied in advance,
and it refuses to run without a TTY. The gate does not restart `sh.samf.agpt-dash`
(mbph, 127.0.0.1:8720) or mbpr's `:8721` — that stays your call.

