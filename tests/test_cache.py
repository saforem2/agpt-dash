import json
import tempfile
import threading
import unittest
from pathlib import Path

from server import CacheManager, NotModified, read_index


class Clock:
    def __init__(self, value=1000):
        self.value = value

    def __call__(self):
        return self.value


class CacheManagerTest(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.cache_file = Path(self.tempdir.name) / "cache.json"
        self.clock = Clock()

    def tearDown(self):
        self.tempdir.cleanup()

    def manager(self, fetcher):
        return CacheManager(
            cache_file=self.cache_file,
            upstream="http://aurora.test/api/backbone",
            refresh_seconds=20,
            stale_seconds=90,
            fetcher=fetcher,
            clock=self.clock,
        )

    def test_successful_refresh_persists_and_reloads_data(self):
        calls = []

        def fetcher(upstream, etag, modified):
            calls.append((upstream, etag, modified))
            return {"chains": {"run": {"live_tip": {"step": 42}}}}, "v1", "today"

        manager = self.manager(fetcher)
        self.assertTrue(manager.refresh())
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["chains"]["run"]["live_tip"]["step"], 42)
        self.assertEqual(snapshot["cache_status"], "fresh")
        self.assertTrue(self.cache_file.exists())

        reloaded = self.manager(fetcher)
        self.assertEqual(reloaded.snapshot()["chains"], snapshot["chains"])
        reloaded.refresh()
        self.assertEqual(calls[-1][1:], ("v1", "today"))

    def test_failure_serves_last_good_cache_without_overwriting_it(self):
        cached = {
            "chains": {"saved": {"live_tip": {"step": 12}}},
            "cached_at": 950,
            "cached_from": "aurora",
        }
        self.cache_file.write_text(json.dumps(cached))
        original = self.cache_file.read_text()

        def failing_fetcher(*args):
            raise OSError("tunnel closed")

        manager = self.manager(failing_fetcher)
        self.assertFalse(manager.refresh())
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["chains"], cached["chains"])
        self.assertEqual(snapshot["cache_status"], "error")
        self.assertIn("tunnel closed", snapshot["cache_error"])
        self.assertEqual(self.cache_file.read_text(), original)

    def test_empty_upstream_chains_preserve_last_good_cache(self):
        cached = {
            "chains": {"saved": {"live_tip": {"step": 12}}},
            "cached_at": 950,
            "cache_revision": 4,
        }
        self.cache_file.write_text(json.dumps(cached))
        original = self.cache_file.read_text()

        manager = self.manager(lambda *args: ({"chains": {}}, None, None))

        self.assertFalse(manager.refresh())
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["chains"], cached["chains"])
        self.assertEqual(snapshot["cache_status"], "error")
        self.assertIn("no chains", snapshot["cache_error"])
        self.assertEqual(self.cache_file.read_text(), original)

    def test_missing_cache_returns_empty_state_on_failure(self):
        manager = self.manager(lambda *args: (_ for _ in ()).throw(OSError("offline")))
        manager.refresh()
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["chains"], {})
        self.assertEqual(snapshot["cache_status"], "error")
        self.assertFalse(self.cache_file.exists())

    def test_empty_persisted_cache_is_rejected(self):
        self.cache_file.write_text(json.dumps({
            "chains": {}, "cached_at": 999, "cache_revision": 8
        }))

        manager = self.manager(lambda *args: (_ for _ in ()).throw(OSError("offline")))
        snapshot = manager.snapshot()

        self.assertEqual(snapshot["chains"], {})
        self.assertEqual(snapshot["cache_status"], "error")
        self.assertIn("cache payload is invalid", snapshot["cache_error"])
        self.assertEqual(snapshot["cache_revision"], 0)

    def test_not_modified_refreshes_cache_age_without_losing_data(self):
        self.cache_file.write_text(json.dumps({
            "chains": {"run": {}}, "cached_at": 900, "cache_etag": "v1"
        }))

        def not_modified(*args):
            raise NotModified()

        manager = self.manager(not_modified)
        self.assertTrue(manager.refresh())
        self.assertEqual(manager.snapshot()["cache_age_seconds"], 0)
        self.assertEqual(json.loads(self.cache_file.read_text())["cached_at"], 1000)

    def test_old_cache_is_stale_even_without_an_error(self):
        self.cache_file.write_text(json.dumps({"chains": {"run": {}}, "cached_at": 800}))
        manager = self.manager(lambda *args: ({"chains": {}}, None, None))
        snapshot = manager.snapshot()
        self.assertTrue(snapshot["stale"])
        self.assertEqual(snapshot["cache_status"], "stale")

    def test_upstream_stale_state_is_preserved(self):
        def stale_fetcher(*args):
            return ({"chains": {"run": {}}, "stale": True,
                     "stale_reason": "backbone refresh in progress"}, None, None)

        manager = self.manager(stale_fetcher)
        manager.refresh()
        snapshot = manager.snapshot()
        self.assertTrue(snapshot["stale"])
        self.assertEqual(snapshot["cache_status"], "stale")
        self.assertEqual(snapshot["stale_reason"], "backbone refresh in progress")

    def test_sanitizes_non_finite_floats_from_upstream_payload(self):
        nan = float("nan")
        inf = float("inf")

        def fetcher(*args):
            return ({
                "chains": {
                    "run": {
                        "series": {"loss": [[1, 2.5], [2, nan], [3, inf], [4, -inf]]},
                        "live_tip": {"step": 4, "loss": nan},
                    }
                }
            }, None, None)

        manager = self.manager(fetcher)
        self.assertTrue(manager.refresh())
        snapshot = manager.snapshot()
        loss = snapshot["chains"]["run"]["series"]["loss"]
        self.assertEqual(loss, [[1, 2.5], [2, None], [3, None], [4, None]])
        self.assertIsNone(snapshot["chains"]["run"]["live_tip"]["loss"])
        # Cache on disk must be strict-JSON safe too.
        raw = self.cache_file.read_text()
        self.assertNotIn("NaN", raw)
        self.assertNotIn("Infinity", raw)

    def test_loads_cache_with_non_finite_literals_from_legacy_upstream(self):
        self.cache_file.write_text('{"chains": {"run": {"series": {"loss": [[1, NaN]]}}}, '
                                    '"cached_at": 950, "cache_revision": 3}')
        manager = self.manager(lambda *args: (_ for _ in ()).throw(OSError("offline")))
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["chains"]["run"]["series"]["loss"], [[1, None]])
        self.assertEqual(snapshot["cache_revision"], 3)
        body = json.dumps(snapshot, allow_nan=False)
        self.assertNotIn("NaN", body)

    def test_status_is_lightweight_and_revision_changes_after_refresh(self):
        manager = self.manager(lambda *args: ({"chains": {"run": {}}, "built_age": 4}, None, None))
        before = manager.status()
        self.assertNotIn("chains", before)
        self.assertEqual(before["cache_revision"], 0)
        manager.refresh()
        after = manager.status()
        self.assertEqual(after["cache_revision"], 1)
        self.assertEqual(after["built_age"], 4)

    def test_status_uses_stable_upstream_revision(self):
        manager = self.manager(lambda *args: ({"chains": {"run": {}}, "web_revision": 7}, None, None))
        manager.refresh()
        self.assertEqual(manager.status()["cache_revision"], 7)
        manager.refresh()
        self.assertEqual(manager.status()["cache_revision"], 7)

        reloaded = self.manager(lambda *args: ({"chains": {}}, None, None))
        self.assertEqual(reloaded.status()["cache_revision"], 7)

    def test_snapshot_and_refresh_do_not_torn_read_revision(self):
        # Writers swap the payload dict rather than mutating it, so a snapshot
        # taken before a refresh must keep the old payload and old revision.
        manager = self.manager(lambda *args: ({"chains": {"old": {}}}, None, None))
        manager.refresh()

        entered = threading.Event()
        release = threading.Event()
        original_refresh = manager.refresh

        def paused_refresh():
            entered.set()
            release.wait(timeout=2)
            return original_refresh()

        result = {}
        thread = threading.Thread(target=lambda: result.update(manager.snapshot()))
        refresh = threading.Thread(target=paused_refresh)

        # snapshot() takes the lock, reads, releases; refresh swaps atomically under the same lock.
        thread.start()
        thread.join(timeout=2)
        self.assertIn("old", result["chains"])
        self.assertEqual(result["cache_revision"], 1)

        manager.fetcher = lambda *args: ({"chains": {"new": {}}}, None, None)
        refresh.start()
        entered.wait(timeout=2)
        release.set()
        refresh.join(timeout=2)
        self.assertEqual(manager.snapshot()["cache_revision"], 2)
        self.assertIn("new", manager.snapshot()["chains"])

    def test_source_ages_advance_with_local_clock(self):
        manager = self.manager(lambda *args: ({
            "chains": {"run": {}},
            "built_age": 10,
            "stale_age_hours": 1,
            "generated_at": 900,
        }, None, None))
        manager.refresh()
        self.clock.value = 1030

        snapshot = manager.snapshot()

        self.assertEqual(snapshot["built_age"], 40)
        self.assertEqual(snapshot["stale_age_hours"], 1 + 30 / 3600)

    def test_index_is_read_fresh_for_each_request(self):
        index_file = Path(self.tempdir.name) / "index.html"
        index_file.write_text("first")
        self.assertEqual(read_index(index_file), b"first")

        index_file.write_text("second")
        self.assertEqual(read_index(index_file), b"second")

    def test_tooltip_uses_same_freshness_as_run_legend(self):
        app = Path(__file__).parents[1] / "js" / "app.js"
        script = app.read_text()
        tooltip = script[script.index("function tooltipHtml"):script.index("function renderFocus")]

        self.assertIn("runAge(chain)", tooltip)
        self.assertNotIn("Date.now()/1000-updated", tooltip)


if __name__ == "__main__":
    unittest.main()

    def test_gutted_upstream_payload_cannot_replace_good_cache(self):
        good = {
            "chains": {
                "run": {"series": {"loss": [[i, 1.0] for i in range(500)]}},
            },
            "cached_at": 950,
            "cache_revision": 4,
        }
        self.cache_file.write_text(json.dumps(good))
        original = self.cache_file.read_text()

        def gutted(*args):
            return ({"chains": {"run": {"series": {"loss": [[0, 1.0]] * 50}}}}, None, None)

        manager = self.manager(gutted)
        self.assertFalse(manager.refresh())
        snapshot = manager.snapshot()
        self.assertEqual(len(snapshot["chains"]["run"]["series"]["loss"]), 500)
        self.assertIn("lost loss history", snapshot["cache_error"])
        self.assertEqual(self.cache_file.read_text(), original)

    def test_upstream_payload_with_enough_history_is_accepted(self):
        good = {
            "chains": {
                "run": {"series": {"loss": [[i, 1.0] for i in range(500)]}},
            },
            "cached_at": 950,
        }
        self.cache_file.write_text(json.dumps(good))

        def mostly_intact(*args):
            return ({"chains": {"run": {"series": {"loss": [[i, 0.9] for i in range(450)]}}}}, None, None)

        manager = self.manager(mostly_intact)
        self.assertTrue(manager.refresh())
        self.assertEqual(len(manager.snapshot()["chains"]["run"]["series"]["loss"]), 450)

    def test_older_upstream_payload_cannot_replace_newer_good_cache(self):
        good = {
            "chains": {
                "run": {"series": {"loss": [[i, 1.0] for i in range(300)]}},
            },
            "cached_at": 950,
            "cache_revision": 4,
            "built_at": 2000.0,
        }
        self.cache_file.write_text(json.dumps(good))
        original = self.cache_file.read_text()

        def older(*args):
            return ({"chains": {"run": {"series": {"loss": [[i, 1.0] for i in range(250)]}}},
                     "built_at": 1000.0}, None, None)

        manager = self.manager(older)
        self.assertFalse(manager.refresh())
        snapshot = manager.snapshot()
        self.assertEqual(snapshot["built_at"], 2000.0)
        self.assertIn("older", snapshot["cache_error"])
        self.assertEqual(self.cache_file.read_text(), original)

    def test_richer_but_older_payload_is_accepted(self):
        good = {
            "chains": {
                "run": {"series": {"loss": [[i, 1.0] for i in range(300)]}},
            },
            "cached_at": 950,
            "built_at": 2000.0,
        }
        self.cache_file.write_text(json.dumps(good))

        def older_richer(*args):
            return ({"chains": {"run": {"series": {"loss": [[i, 1.0] for i in range(400)]}}},
                     "built_at": 1000.0}, None, None)

        manager = self.manager(older_richer)
        self.assertTrue(manager.refresh())
        self.assertEqual(len(manager.snapshot()["chains"]["run"]["series"]["loss"]), 400)
