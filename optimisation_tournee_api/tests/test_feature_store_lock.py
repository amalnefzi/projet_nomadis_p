import sys
import unittest
from pathlib import Path
from unittest import mock


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

import nomadis_feature_store as store  # noqa: E402


class _FakeResult:
    def __init__(self, value):
        self.value = value

    def scalar(self):
        return self.value


class _FakeConnection:
    def __init__(self, lock_granted, calls):
        self.lock_granted = lock_granted
        self.calls = calls

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, statement, params=None):
        self.calls.append((str(statement), dict(params or {})))
        if 'GET_LOCK' in str(statement):
            return _FakeResult(1 if self.lock_granted else 0)
        return _FakeResult(1)


class _FakeMysqlEngine:
    def __init__(self, lock_granted):
        self.dialect = mock.Mock()
        self.dialect.name = 'mysql'
        self.calls = []
        self.lock_granted = lock_granted

    def connect(self):
        return _FakeConnection(self.lock_granted, self.calls)


class FeatureStoreWriteLockTests(unittest.TestCase):
    def test_busy_lock_with_short_timeout_fails_fast_without_writing(self):
        engine = _FakeMysqlEngine(lock_granted=False)
        with mock.patch.object(store, 'ensure_feature_store_tables'), \
             mock.patch.object(store, '_persist_feature_store_snapshot_locked') as write:
            with self.assertRaisesRegex(RuntimeError, 'lock not acquired'):
                store.persist_feature_store_snapshot(engine, {}, {}, lock_timeout_seconds=5)

        write.assert_not_called()
        get_lock = [params for statement, params in engine.calls if 'GET_LOCK' in statement]
        self.assertEqual(get_lock[0]['timeout'], 5)

    def test_default_timeout_is_the_build_timeout_and_lock_is_released(self):
        engine = _FakeMysqlEngine(lock_granted=True)
        with mock.patch.object(store, 'ensure_feature_store_tables'), \
             mock.patch.object(store, '_persist_feature_store_snapshot_locked', return_value={'ok': True}):
            self.assertEqual(store.persist_feature_store_snapshot(engine, {}, {}), {'ok': True})

        statements = [statement for statement, _ in engine.calls]
        get_lock = [params for statement, params in engine.calls if 'GET_LOCK' in statement]
        self.assertEqual(get_lock[0]['timeout'], store.FEATURE_STORE_BUILD_TIMEOUT_SECONDS)
        self.assertTrue(any('RELEASE_LOCK' in statement for statement in statements))


if __name__ == '__main__':
    unittest.main()
