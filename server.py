#!/usr/bin/env python3
"""agpt-dash server with a persistent stale-while-revalidate cache."""
from __future__ import annotations

import argparse
import http.server
import json
import math
import os
import socketserver
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
CACHE_FILE = Path(os.environ.get("AGPT_CACHE_FILE", Path.home() / ".agpt-dash" / "cache.json"))
UPSTREAM = os.environ.get("AGPT_UPSTREAM", "http://127.0.0.1:8712/api/backbone")
# REFRESH_SECONDS=0 disables the background poll entirely; refresh then happens
# only when the user presses the button. The background loop used to re-hit the
# upstream every 20s even when nobody was looking.
REFRESH_SECONDS = int(os.environ.get("AGPT_REFRESH_SECONDS", "0"))
STALE_SECONDS = max(1, int(os.environ.get("AGPT_STALE_SECONDS", "90")))
SYNC_CMD = os.environ.get("AGPT_SYNC_CMD", "")
SYNC_TIMEOUT = float(os.environ.get("AGPT_SYNC_TIMEOUT", "120"))
SYNC_LOG = os.environ.get("AGPT_SYNC_LOG", str(Path.home() / ".agpt-dash" / "sync.log"))


class NotModified(Exception):
    """The upstream confirmed that the cached representation is current."""


def finite_number(value, fallback=None):
    """Return finite JSON numbers while rejecting booleans and malformed values."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return fallback
    return value if math.isfinite(value) else fallback


def sanitize_json(value):
    """Recursively replace non-finite floats (NaN/Inf) with None.

    Browsers cannot JSON.parse literal ``NaN``/``Infinity``; a single bad point
    in an Aurora backbone payload otherwise blinds the whole dashboard.
    """
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {key: sanitize_json(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_json(item) for item in value]
    return value


# Fast-moving Aurora experiments re-embed into a fresh backbone, which is why a
# newer payload legitimately carries newer points. What we must never do is
# silently roll BACK to an older snapshot: that is what happened when the
# Aurora cache was rebuilt from stale inputs and mbph happily swapped 8,253
# points of Dec-7 data for an older Dec-5 snapshot. Refuse that swap too.
LOSS_RETENTION = float(os.environ.get("AGPT_LOSS_RETENTION", "0.6"))
LOSS_RETENTION_MIN = int(os.environ.get("AGPT_LOSS_RETENTION_MIN", "200"))
# Set AGPT_ALLOW_REGRESSION=1 to force acceptance of an older snapshot (e.g.
# after an intentional rollback upstream). Bypass is opt-in only.
ALLOW_REGRESSION = os.environ.get("AGPT_ALLOW_REGRESSION") == "1"
# Set AGPT_ALLOW_SHRINK=1 for a one-off deliberate upstream shrink (e.g. a
# deliberately trimmed rebuild). Bypass is opt-in, never the default.
ALLOW_SHRINK = os.environ.get("AGPT_ALLOW_SHRINK") == "1"


def loss_points(payload):
    total = 0
    chains = payload.get("chains") if isinstance(payload, dict) else None
    if not isinstance(chains, dict):
        return 0
    for chain in chains.values():
        series = chain.get("series") if isinstance(chain, dict) else None
        loss = series.get("loss") if isinstance(series, dict) else None
        if isinstance(loss, list):
            total += len(loss)
    return total


def _loads_tolerant(text):
    # Upstream historically emitted bare NaN/Infinity, which are invalid JSON
    # but accepted by Python's json.loads. Parse then strip non-finite floats.
    return sanitize_json(json.loads(text))

def fetch_upstream(upstream, etag=None, last_modified=None):
    headers = {"Accept": "application/json"}
    if etag:
        headers["If-None-Match"] = etag
    if last_modified:
        headers["If-Modified-Since"] = last_modified
    request = urllib.request.Request(upstream, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = _loads_tolerant(response.read().decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("upstream payload must be a JSON object")
            return data, response.headers.get("ETag"), response.headers.get("Last-Modified")
    except urllib.error.HTTPError as error:
        if error.code == 304:
            raise NotModified from error
        raise


class CacheManager:
    def __init__(self, cache_file=CACHE_FILE, upstream=UPSTREAM,
                 refresh_seconds=REFRESH_SECONDS, stale_seconds=STALE_SECONDS,
                 fetcher=fetch_upstream, clock=time.time):
        self.cache_file = Path(cache_file)
        self.upstream = upstream
        self.refresh_seconds = refresh_seconds
        self.stale_seconds = stale_seconds
        self.fetcher = fetcher
        self.clock = clock
        self._lock = threading.Lock()
        self._refresh_lock = threading.Lock()
        self._wake = threading.Event()
        self._stop = threading.Event()
        self._thread = None
        self._payload = None
        self._cached_at = None
        self._last_attempt_at = None
        self._last_error = None
        self._etag = None
        self._last_modified = None
        self._source_observed_at = None
        self._refreshing = False
        self._revision = 0
        self._load()

    def _load(self):
        try:
            payload = sanitize_json(json.loads(self.cache_file.read_text()))
            if (not isinstance(payload, dict)
                    or not isinstance(payload.get("chains"), dict)
                    or not payload["chains"]):
                raise ValueError("cache payload is invalid")
            with self._lock:
                self._payload = payload
                mtime = self.cache_file.stat().st_mtime
                self._cached_at = finite_number(payload.get("cached_at"), mtime)
                self._etag = payload.get("cache_etag")
                self._last_modified = payload.get("cache_last_modified")
                self._source_observed_at = finite_number(
                    payload.get("cache_source_observed_at"), self._cached_at
                )
                self._revision = finite_number(
                    payload.get("cache_revision", payload.get("web_revision", 0)), 0
                )
        except FileNotFoundError:
            return
        except (OSError, ValueError, json.JSONDecodeError) as error:
            with self._lock:
                self._last_error = f"could not read local cache: {error}"

    def _write(self, payload):
        self.cache_file.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix="cache.", suffix=".json", dir=self.cache_file.parent)
        try:
            with os.fdopen(fd, "w") as stream:
                json.dump(sanitize_json(payload), stream, separators=(",", ":"), allow_nan=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp_name, self.cache_file)
        except Exception:
            try:
                os.unlink(temp_name)
            except OSError:
                pass
            raise

    def refresh(self):
        if not self._refresh_lock.acquire(blocking=False):
            return False
        try:
            with self._lock:
                self._refreshing = True
                self._last_attempt_at = self.clock()
                etag, last_modified = self._etag, self._last_modified
            try:
                fetched, etag, last_modified = self.fetcher(self.upstream, etag, last_modified)
                data = sanitize_json(fetched) if isinstance(fetched, dict) else fetched
                if not isinstance(data, dict) or not isinstance(data.get("chains"), dict) or not data["chains"]:
                    raise ValueError("upstream payload contains no chains")
                incoming_points = loss_points(data)
                with self._lock:
                    current = self._payload or {}
                    current_points = loss_points(current)
                    current_built = finite_number(current.get("built_at"))
                incoming_built = finite_number(data.get("built_at"))
                if (not ALLOW_SHRINK and current_points >= LOSS_RETENTION_MIN
                        and incoming_points < LOSS_RETENTION * current_points):
                    raise ValueError(
                        f"upstream payload lost loss history "
                        f"({incoming_points} points vs {current_points} served); keeping last-known-good"
                    )
                if (not ALLOW_REGRESSION and current_built is not None and incoming_built is not None
                        and incoming_built < current_built and incoming_points <= current_points):
                    raise ValueError(
                        f"upstream payload is older (built_at {incoming_built:.0f} < {current_built:.0f}) "
                        f"and no richer ({incoming_points} vs {current_points} points); keeping last-known-good"
                    )
                now = self.clock()
                payload = dict(data)
                source_revision = finite_number(data.get("web_revision"))
                if source_revision is None:
                    source_revision = self._revision + 1
                payload["cache_revision"] = source_revision
                payload.update({
                    "cached_at": now,
                    "cached_from": self.upstream,
                    "cache_etag": etag,
                    "cache_last_modified": last_modified,
                    "cache_source_observed_at": now,
                })
                self._write(payload)
                with self._lock:
                    self._payload = payload
                    self._cached_at = now
                    self._etag = etag
                    self._last_modified = last_modified
                    self._source_observed_at = now
                    self._last_error = None
                    self._revision = source_revision
                return True
            except NotModified:
                now = self.clock()
                with self._lock:
                    self._cached_at = now
                    self._last_error = None
                    if self._payload is not None:
                        # Replace rather than mutate so snapshot() readers never see a half-updated dict.
                        self._payload = {**self._payload, "cached_at": now}
                        payload = dict(self._payload)
                    else:
                        payload = None
                if payload is not None:
                    try:
                        self._write(payload)
                    except OSError as error:
                        with self._lock:
                            self._last_error = f"could not update local cache: {error}"
                        return False
                return True
            except Exception as error:
                with self._lock:
                    self._last_error = f"upstream unreachable: {error}"
                return False
            finally:
                with self._lock:
                    self._refreshing = False
        finally:
            self._refresh_lock.release()

    def snapshot(self):
        with self._lock:
            now = self.clock()
            # Shallow copy: writers swap the payload dict rather than mutating it,
            # so nested dicts are safe to read/serialize without copying 1.4 MB per poll.
            payload = dict(self._payload) if self._payload is not None else {"chains": {}}
            age = max(0, now - self._cached_at) if self._cached_at is not None else None
            source_elapsed = max(0, now - self._source_observed_at) if self._source_observed_at is not None else 0
            for key in ("built_age", "web_age"):
                value = finite_number(payload.get(key))
                if value is not None:
                    payload[key] = value + source_elapsed
            stale_age = finite_number(payload.get("stale_age_hours"))
            if stale_age is not None:
                payload["stale_age_hours"] = stale_age + source_elapsed / 3600
            source_stale = bool(payload.get("stale"))
            source_reason = payload.get("stale_reason")
            stale = (self._payload is None or age > self.stale_seconds
                     or self._last_error is not None or source_stale)
            if self._payload is None:
                status = "error" if self._last_error else "empty"
            elif self._last_error:
                status = "error"
            elif age > self.stale_seconds or source_stale:
                status = "stale"
            elif self._refreshing:
                status = "refreshing"
            else:
                status = "fresh"
            payload.update({
                "cached_at": self._cached_at,
                "cached_from": payload.get("cached_from", self.upstream),
                "stale": stale,
                "stale_reason": (self._last_error or source_reason) if stale else None,
                "cache_error": self._last_error,
                "cache_status": status,
                "cache_age_seconds": age,
                "refreshing": self._refreshing,
                "last_attempt_at": self._last_attempt_at,
                "refresh_interval_seconds": self.refresh_seconds,
                "cache_revision": self._revision,
            })
            return payload

    def status(self):
        with self._lock:
            now = self.clock()
            payload = self._payload or {}
            age = max(0, now - self._cached_at) if self._cached_at is not None else None
            source_elapsed = max(0, now - self._source_observed_at) if self._source_observed_at is not None else 0
            source_stale = bool(payload.get("stale"))
            source_reason = payload.get("stale_reason")
            stale = (self._payload is None or (age is not None and age > self.stale_seconds)
                     or self._last_error is not None or source_stale)
            if self._payload is None:
                status = "error" if self._last_error else "empty"
            elif self._last_error:
                status = "error"
            elif (age is not None and age > self.stale_seconds) or source_stale:
                status = "stale"
            elif self._refreshing:
                status = "refreshing"
            else:
                status = "fresh"
            source_age = lambda v: (v + source_elapsed) if finite_number(v) is not None else None
            return {
                "cached_at": self._cached_at,
                "cached_from": payload.get("cached_from", self.upstream),
                "stale": stale,
                "stale_reason": (self._last_error or source_reason) if stale else None,
                "cache_error": self._last_error,
                "cache_status": status,
                "cache_age_seconds": age,
                "refreshing": self._refreshing,
                "last_attempt_at": self._last_attempt_at,
                "refresh_interval_seconds": self.refresh_seconds,
                "built_at": payload.get("built_at"),
                "built_age": source_age(payload.get("built_age")),
                "generated_at": payload.get("generated_at"),
                "stale_age_hours": (finite_number(payload.get("stale_age_hours")) + source_elapsed / 3600
                                    if finite_number(payload.get("stale_age_hours")) is not None else None),
                "live_window": payload.get("live_window"),
                "cache_revision": self._revision,
            }

    def request_refresh(self, manual=False):
        if manual:
            if SYNC_CMD:
                # Refresh button: pull the freshest backbone from Aurora first,
                # then re-read the file it just wrote, inline, so the response
                # to the button press reflects the new payload.
                try:
                    with open(SYNC_LOG, "ab") as log:
                        subprocess.run(
                            SYNC_CMD, shell=True, check=False,
                            timeout=SYNC_TIMEOUT,
                            stdout=log, stderr=subprocess.STDOUT,
                        )
                except (OSError, subprocess.SubprocessError) as error:
                    self._last_error = f"aurora pull failed: {error}"
            # Refresh synchronously so the button's response reflects the new
            # payload; otherwise the 20s background tick races the user's click.
            self.refresh()
            return
        self._wake.set()
    def start(self):
        if self._thread and self._thread.is_alive():
            return
        self._thread = threading.Thread(target=self._run, name="aurora-cache-refresh", daemon=True)
        self._thread.start()

    def _run(self):
        if self.refresh_seconds <= 0:
            # Manual-only mode: wait for the refresh button. First wake still
            # loads whatever is already on disk so the page has something to show.
            self._wake.clear()
            self.refresh()
            while not self._stop.is_set():
                self._wake.wait()
                self._wake.clear()
                if self._stop.is_set():
                    return
                self.refresh()
            return
        while not self._stop.is_set():
            self._wake.clear()
            self.refresh()
            self._wake.wait(self.refresh_seconds)

    def stop(self):
        self._stop.set()
        self._wake.set()
        if self._thread:
            self._thread.join(timeout=2)


INDEX_FILE = HERE / "index.html"
MANAGER = CacheManager()


def read_index(index_file=INDEX_FILE):
    """Read the current page so HTML and separately served assets stay in sync."""
    return index_file.read_bytes()


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _json(self, payload, status=200):
        body = json.dumps(sanitize_json(payload), allow_nan=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path.split("?")[0] == "/api/refresh":
            MANAGER.request_refresh(manual=True)
            self._json({"accepted": True}, 202)
        else:
            self.send_error(404)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/":
            body = read_index()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif path == "/api/backbone":
            self._json(MANAGER.snapshot())
        elif path == "/api/status":
            self._json(MANAGER.status())
        elif path.startswith(("/js/", "/css/", "/webassets/")) or path == "/favicon.ico":
            file_path = (HERE / path.lstrip("/")).resolve()
            if HERE not in file_path.parents or not file_path.is_file():
                self.send_error(404)
                return
            body = file_path.read_bytes()
            content_type = {
                ".js": "text/javascript", ".css": "text/css", ".ico": "image/x-icon"
            }.get(file_path.suffix, "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_error(404)


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=int(os.environ.get("AGPT_PORT", "8720")))
    parser.add_argument("--host", default=os.environ.get("AGPT_HOST", "127.0.0.1"))
    args = parser.parse_args()
    print(f"agpt-dash: upstream={UPSTREAM}")
    print(f"agpt-dash: cache={CACHE_FILE}")
    print(f"agpt-dash: refresh={REFRESH_SECONDS}s")
    print(f"agpt-dash: http://{args.host}:{args.port}")
    MANAGER.start()
    with Server((args.host, args.port), Handler) as server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nstopped.")
        finally:
            MANAGER.stop()


if __name__ == "__main__":
    raise SystemExit(main())
