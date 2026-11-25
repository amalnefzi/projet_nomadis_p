import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

import nomadis_feature_store as fs  # noqa: E402


def _row(txn_count):
    return {
        "source_max_date": "2026-10-21",
        "txn_count": txn_count,
        "client_count": 10,
        "txn_day_count": 5,
        "total_net_amount": 100.0,
        "max_doc_code": "FC1",
    }


class SourceSummaryCacheTest(unittest.TestCase):
    def setUp(self):
        fs._source_summary_cache.clear()
        fs._source_summary_refreshing.clear()
        self.engine = object()

    def _expire_cache(self, seconds):
        key = next(iter(fs._source_summary_cache))
        stamp, row = fs._source_summary_cache[key]
        fs._source_summary_cache[key] = (stamp - seconds, row)

    def test_fresh_cache_does_not_query_again(self):
        with mock.patch.object(fs, "_query_source_summary_row", return_value=_row(1)) as query:
            fs.build_feature_store_source_summary(self.engine)
            fs.build_feature_store_source_summary(self.engine, allow_stale=True)
        self.assertEqual(query.call_count, 1)

    def test_stale_cache_is_served_immediately_and_refreshed_in_background(self):
        refreshed = threading.Event()

        def slow_query(engine, upper_bound):
            if query.call_count > 1:
                refreshed.set()
                return _row(2)
            return _row(1)

        with mock.patch.object(fs, "_query_source_summary_row", side_effect=slow_query) as query:
            first = fs.build_feature_store_source_summary(self.engine)
            self._expire_cache(fs.FEATURE_STORE_SUMMARY_CACHE_SECONDS + 1)
            started = time.perf_counter()
            stale = fs.build_feature_store_source_summary(self.engine, allow_stale=True)
            self.assertLess(time.perf_counter() - started, 0.5)
            self.assertEqual(stale["txn_count"], first["txn_count"])
            self.assertTrue(refreshed.wait(5))
            deadline = time.time() + 5
            while fs._source_summary_refreshing and time.time() < deadline:
                time.sleep(0.01)
            updated = fs.build_feature_store_source_summary(self.engine, allow_stale=True)
        self.assertEqual(updated["txn_count"], 2)

    def test_rebuild_path_never_uses_a_stale_value(self):
        with mock.patch.object(fs, "_query_source_summary_row", side_effect=[_row(1), _row(3)]) as query:
            fs.build_feature_store_source_summary(self.engine)
            self._expire_cache(fs.FEATURE_STORE_SUMMARY_CACHE_SECONDS + 1)
            summary = fs.build_feature_store_source_summary(self.engine)
        self.assertEqual(query.call_count, 2)
        self.assertEqual(summary["txn_count"], 3)

    def test_too_old_cache_is_recomputed_even_on_request_path(self):
        with mock.patch.object(fs, "_query_source_summary_row", side_effect=[_row(1), _row(4)]) as query:
            fs.build_feature_store_source_summary(self.engine)
            self._expire_cache(fs.FEATURE_STORE_SUMMARY_MAX_STALE_SECONDS + 1)
            summary = fs.build_feature_store_source_summary(self.engine, allow_stale=True)
        self.assertEqual(query.call_count, 2)
        self.assertEqual(summary["txn_count"], 4)


if __name__ == "__main__":
    unittest.main()
