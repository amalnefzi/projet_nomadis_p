import sys
import unittest
from pathlib import Path
from unittest import mock
from datetime import date

import pandas as pd
from sqlalchemy import create_engine, event


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

import api_ia  # noqa: E402
import nomadis_feature_store as feature_store_module  # noqa: E402
from nomadis_feature_engineering import build_valid_sales_document_filters  # noqa: E402
from nomadis_feature_store import (  # noqa: E402
    FEATURE_SCHEMA_VERSION,
    build_feature_store_source_summary,
    compute_effective_history_cutoff,
    feature_store_covers_target_date,
    load_active_feature_store_frame,
    persist_feature_store_snapshot,
    feature_store_is_current,
)


class NomadisFeatureStoreServingTest(unittest.TestCase):
    def setUp(self):
        self.original_df_master = api_ia.df_master
        self.original_df_daily_demand = api_ia.df_daily_demand
        self.original_df_prefs = api_ia.df_prefs
        self.original_prediction_history_source = api_ia.prediction_history_source
        self.original_feature_store_state = api_ia.feature_store_state
        self.original_feature_store_refresh_thread = api_ia.feature_store_refresh_thread
        self.original_feature_store_refresh_last_result = api_ia.feature_store_refresh_last_result

    def tearDown(self):
        api_ia.df_master = self.original_df_master
        api_ia.df_daily_demand = self.original_df_daily_demand
        api_ia.df_prefs = self.original_df_prefs
        api_ia.prediction_history_source = self.original_prediction_history_source
        api_ia.feature_store_state = self.original_feature_store_state
        api_ia.feature_store_refresh_thread = self.original_feature_store_refresh_thread
        api_ia.feature_store_refresh_last_result = self.original_feature_store_refresh_last_result

    def _create_feature_store_engine(self):
        engine = create_engine("sqlite:///:memory:")
        with engine.begin() as connection:
            connection.exec_driver_sql("""
                CREATE TABLE nomadis_client_feature_store (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feature_state_version TEXT NOT NULL,
                    feature_schema_version TEXT NOT NULL,
                    source_data_watermark TEXT NOT NULL,
                    source_max_date TEXT,
                    computed_at TEXT,
                    client_code TEXT NOT NULL,
                    date_doc TEXT NOT NULL,
                    region TEXT,
                    delegation TEXT,
                    routing_code TEXT,
                    home_commercial TEXT,
                    potentiel REAL,
                    ca_jour REAL,
                    qte_jour REAL,
                    docs_jour REAL,
                    line_items_jour REAL,
                    product_refs_jour REAL,
                    achat_target INTEGER,
                    jour_semaine INTEGER,
                    day_of_month INTEGER,
                    week_of_month INTEGER,
                    days_to_month_end INTEGER,
                    is_month_start INTEGER,
                    is_month_end INTEGER,
                    nbr_visites_hist REAL,
                    nbr_visites_jour REAL,
                    days_since_last_order REAL,
                    vente_last REAL,
                    qte_last REAL,
                    docs_last REAL,
                    line_items_last REAL,
                    product_refs_last REAL,
                    vente_avg_3 REAL,
                    qte_avg_3 REAL,
                    docs_avg_3 REAL,
                    line_items_avg_3 REAL,
                    product_refs_avg_3 REAL,
                    ca_last_7d REAL,
                    ca_last_30d REAL,
                    ca_last_60d REAL,
                    ca_last_90d REAL,
                    qte_last_7d REAL,
                    qte_last_30d REAL,
                    qte_last_60d REAL,
                    qte_last_90d REAL,
                    docs_last_30d REAL,
                    docs_last_90d REAL,
                    line_items_last_30d REAL,
                    line_items_last_90d REAL,
                    product_refs_last_30d REAL,
                    product_refs_last_90d REAL,
                    orders_last_7d REAL,
                    orders_last_30d REAL,
                    orders_last_60d REAL,
                    orders_last_90d REAL,
                    avg_ca_per_order_90d REAL,
                    avg_qte_per_order_90d REAL,
                    avg_docs_per_order_90d REAL,
                    avg_line_items_per_order_90d REAL,
                    avg_product_refs_per_order_90d REAL,
                    weekday_purchase_rate REAL,
                    days_since_last_same_weekday_order REAL,
                    days_between_last_orders REAL,
                    avg_days_between_orders_5 REAL,
                    order_gap_ratio REAL,
                    recent_ca_trend REAL,
                    recent_qte_trend REAL,
                    avg_price_hist REAL,
                    month INTEGER,
                    created_at TEXT,
                    updated_at TEXT
                )
            """)
            connection.exec_driver_sql("""
                CREATE TABLE nomadis_feature_store_state (
                    state_key TEXT PRIMARY KEY,
                    active_feature_schema_version TEXT,
                    active_feature_state_version TEXT,
                    active_source_data_watermark TEXT,
                    active_source_max_date TEXT,
                    active_row_count INTEGER,
                    active_client_count INTEGER,
                    active_computed_at TEXT,
                    active_source_summary_json TEXT,
                    status TEXT NOT NULL DEFAULT 'missing',
                    rebuild_reason TEXT,
                    rebuild_started_at TEXT,
                    last_completed_at TEXT,
                    error_message TEXT
                )
            """)
            connection.exec_driver_sql("""
                INSERT INTO nomadis_feature_store_state (state_key, status)
                VALUES ('active', 'missing')
            """)
        return engine

    def _build_feature_rows(self, row_count, *, day="2026-08-11", client_start=158):
        rows = []
        base_date = pd.Timestamp(day)
        for index in range(row_count):
            rows.append({
                "client_code": str(client_start + index).zfill(5),
                "date": base_date + pd.Timedelta(days=index % 2),
                "region": "GT",
                "delegation": "Ariana",
                "routing_code": "1",
                "home_commercial": "1",
                "potentiel": 12.0 + index,
                "vente_nette": 44.7 + index,
                "qte_totale": 9.6 + index,
                "achat_target": 1,
                "jour_semaine": 2,
                "day_of_month": 11 + (index % 2),
                "week_of_month": 2,
                "days_to_month_end": 20 - (index % 2),
                "is_month_start": 0,
                "is_month_end": 0,
                "nbr_visites_hist": 8,
                "nbr_visites_jour": 4,
                "days_since_last_order": 1,
                "vente_last": 233.013 + index,
                "qte_last": 24 + index,
                "docs_last": 1,
                "line_items_last": 2,
                "product_refs_last": 2,
                "vente_avg_3": 163.0 + index,
                "qte_avg_3": 12.0 + index,
                "docs_avg_3": 1.0,
                "line_items_avg_3": 2.0,
                "product_refs_avg_3": 2.0,
                "ca_last_7d": 233.013 + index,
                "ca_last_30d": 233.013 + index,
                "ca_last_60d": 233.013 + index,
                "ca_last_90d": 233.013 + index,
                "qte_last_7d": 24.0 + index,
                "qte_last_30d": 24.0 + index,
                "qte_last_60d": 24.0 + index,
                "qte_last_90d": 24.0 + index,
                "docs_last_30d": 1.0,
                "docs_last_90d": 1.0,
                "line_items_last_30d": 2.0,
                "line_items_last_90d": 2.0,
                "product_refs_last_30d": 2.0,
                "product_refs_last_90d": 2.0,
                "orders_last_7d": 1.0,
                "orders_last_30d": 1.0,
                "orders_last_60d": 1.0,
                "orders_last_90d": 1.0,
                "avg_ca_per_order_90d": 233.013 + index,
                "avg_qte_per_order_90d": 24.0 + index,
                "avg_docs_per_order_90d": 1.0,
                "avg_line_items_per_order_90d": 2.0,
                "avg_product_refs_per_order_90d": 2.0,
                "weekday_purchase_rate": 0.5,
                "days_since_last_same_weekday_order": 7.0,
                "days_between_last_orders": 7.0,
                "avg_days_between_orders_5": 7.0,
                "order_gap_ratio": 1.0,
                "recent_ca_trend": 0.1,
                "recent_qte_trend": 0.1,
                "avg_price_hist": 7.35,
                "month": 8,
            })
        return pd.DataFrame(rows)

    def _persist_snapshot_for_test(self, engine, features, source_summary, reason):
        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True):
            return persist_feature_store_snapshot(
                engine,
                {"features": features},
                source_summary,
                reason=reason,
            )

    def test_feature_store_current_depends_on_active_snapshot_and_watermark(self):
        source_summary = {"watermark": "sha1:abc"}
        state = {
            "status": "failed",
            "active_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "active_feature_state_version": "sha1:state",
            "active_source_data_watermark": "sha1:abc",
        }
        self.assertTrue(feature_store_is_current(state, source_summary))

        mismatched = dict(state, active_source_data_watermark="sha1:def")
        self.assertFalse(feature_store_is_current(mismatched, source_summary))

    def test_feature_store_stays_current_until_serving_horizon_gets_close(self):
        state = {
            "active_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "active_feature_state_version": "sha1:state",
            "active_source_data_watermark": "sha1:abc",
            "active_source_summary": {"serving_horizon_end_date": "2027-03-05"},
        }
        next_day = {"watermark": "sha1:abc", "source_upper_bound_date": "2026-11-10"}
        self.assertTrue(feature_store_is_current(state, next_day))

        horizon_too_close = {"watermark": "sha1:abc", "source_upper_bound_date": "2027-01-20"}
        self.assertFalse(feature_store_is_current(state, horizon_too_close))

    def test_effective_cutoff_uses_prediction_date_minus_one_day_and_source_max(self):
        state = {"active_source_max_date": "2026-08-11"}
        cutoff = compute_effective_history_cutoff("2026-08-12", state)
        self.assertEqual(cutoff.date().isoformat(), "2026-08-11")

        future_source_state = {"active_source_max_date": "2035-02-15"}
        no_leak_cutoff = compute_effective_history_cutoff("2026-08-12", future_source_state)
        self.assertEqual(no_leak_cutoff.date().isoformat(), "2026-08-11")

        limited_state = {"active_source_max_date": "2026-07-15"}
        bounded_cutoff = compute_effective_history_cutoff("2026-08-12", limited_state)
        self.assertEqual(bounded_cutoff.date().isoformat(), "2026-07-15")

    def test_load_feature_store_runtime_builds_daily_history_from_store_not_csv(self):
        store_history = pd.DataFrame([
            {
                "client_code": "00158",
                "history_date": pd.Timestamp("2026-08-11"),
                "date_doc": pd.Timestamp("2026-08-11"),
                "ca_jour": 120.0,
                "qte_jour": 8.0,
                "achat_target": 1,
                "jour_semaine": 2,
                "region": "GT",
                "delegation": "Ariana",
                "routing_code": "1",
                "home_commercial": "1",
            }
        ])
        loaded_state = {
            "active_source_max_date": "2026-08-11",
            "active_source_data_watermark": "sha1:abc",
            "active_feature_state_version": "sha1:state",
        }
        observed = {}

        def fake_load_daily_demand_history(history, prefer_csv=True):
            observed["prefer_csv"] = prefer_csv
            observed["history_rows"] = len(history)
            return pd.DataFrame([{
                "date_doc": pd.Timestamp("2026-08-11"),
                "jour_semaine": 2,
                "total_ca": 120.0,
                "total_qte": 8.0,
                "buyers": 1,
                "active_clients": 1,
            }])

        with mock.patch.object(api_ia, "load_active_feature_store_frame", return_value=(store_history, loaded_state)), \
             mock.patch.object(api_ia, "build_preferences_frame", return_value=pd.DataFrame(columns=["client_code", "produit_nom", "produit_code", "qte_moyenne"])), \
             mock.patch.object(api_ia, "load_daily_demand_history", side_effect=fake_load_daily_demand_history):
            ready = api_ia.load_feature_store_runtime(engine=object())

        self.assertTrue(ready)
        self.assertEqual(api_ia.prediction_history_source, "canonical_feature_store")
        self.assertFalse(observed["prefer_csv"])
        self.assertEqual(observed["history_rows"], 1)

    def test_build_daily_demand_history_accepts_canonical_runtime_column_names(self):
        history = pd.DataFrame([
            {
                "client_code": "00158",
                "date": pd.Timestamp("2026-08-11"),
                "history_date": pd.Timestamp("2026-08-11"),
                "vente_nette": 120.0,
                "qte_totale": 8.0,
                "achat_target": 1,
            },
            {
                "client_code": "00159",
                "date": pd.Timestamp("2026-08-11"),
                "history_date": pd.Timestamp("2026-08-11"),
                "vente_nette": 30.0,
                "qte_totale": 2.0,
                "achat_target": 1,
            },
        ])

        daily = api_ia.build_daily_demand_history(history)

        self.assertEqual(len(daily), 1)
        self.assertEqual(daily.iloc[0]["date_doc"].date().isoformat(), "2026-08-11")
        self.assertEqual(float(daily.iloc[0]["total_ca"]), 150.0)
        self.assertEqual(float(daily.iloc[0]["total_qte"]), 10.0)
        self.assertEqual(int(daily.iloc[0]["buyers"]), 2)
        self.assertEqual(int(daily.iloc[0]["active_clients"]), 2)

    def test_select_prediction_candidates_uses_canonical_store_cutoff(self):
        api_ia.df_master = pd.DataFrame([
            {
                "client_code": "00158",
                "history_date": pd.Timestamp("2026-08-12"),
                "date": pd.Timestamp("2026-08-12"),
                "jour_semaine": 3,
                "vente_last": 233.013,
                "region": "GT",
                "delegation": "Ariana",
                "routing_code": "1",
                "home_commercial": "1",
            },
            {
                "client_code": "00158",
                "history_date": pd.Timestamp("2026-08-19"),
                "date": pd.Timestamp("2026-08-19"),
                "jour_semaine": 3,
                "vente_last": 777.0,
                "region": "GT",
                "delegation": "Ariana",
                "routing_code": "1",
                "home_commercial": "1",
            },
        ])
        api_ia.prediction_history_source = "canonical_feature_store"

        with mock.patch.object(api_ia, "ensure_feature_store_ready_for_target_date", return_value={
            "status": "ready",
            "effective_cutoff": "2026-08-11",
        }), mock.patch.object(api_ia, "build_feature_store_source_data_version", return_value="sha1:abc"):
            candidates, history_meta = api_ia.select_prediction_candidates("2026-08-12", 3)

        self.assertEqual(history_meta["history_source"], "canonical_feature_store")
        self.assertEqual(history_meta["history_cutoff_date"], "2026-08-11")
        self.assertEqual(history_meta["history_trusted_max_date"], "2026-08-11")
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates.iloc[0]["client_code"], "00158")
        self.assertEqual(pd.Timestamp(candidates.iloc[0]["date"]).date().isoformat(), "2026-08-12")
        self.assertEqual(float(candidates.iloc[0]["vente_last"]), 233.013)

    def test_feature_store_target_coverage_uses_serving_horizon(self):
        state = {
            "active_source_summary": {
                "serving_horizon_end_date": "2026-12-10"
            }
        }
        self.assertTrue(feature_store_covers_target_date(state, "2026-09-01"))
        self.assertFalse(feature_store_covers_target_date(state, "2027-01-05"))

    def test_build_feature_store_source_summary_keeps_real_query_counts(self):
        fake_row = {
            "source_max_date": date(2026, 8, 11),
            "txn_count": 11168,
            "client_count": 850,
            "txn_day_count": 541,
            "total_net_amount": 2258440.853,
            "max_doc_code": "FAC24700106",
        }

        class FakeResult:
            def mappings(self):
                return self

            def first(self):
                return fake_row

        class FakeConnection:
            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                return False

            def execute(self, *args, **kwargs):
                return FakeResult()

        class FakeEngine:
            def connect(self):
                return FakeConnection()

        summary = build_feature_store_source_summary(
            FakeEngine(),
            reference_now="2026-08-12",
            target_date="2026-08-12",
        )

        self.assertEqual(summary["source_upper_bound_date"], "2026-08-11")
        self.assertEqual(summary["source_max_date"], "2026-08-11")
        self.assertEqual(summary["txn_count"], 11168)
        self.assertEqual(summary["client_count"], 850)
        self.assertEqual(summary["txn_day_count"], 541)
        self.assertAlmostEqual(summary["total_net_amount"], 2258440.853, places=3)
        self.assertEqual(summary["max_doc_code"], "FAC24700106")

        # Sans nouvelle vente, l'empreinte ne change pas d'un jour a l'autre.
        next_day = build_feature_store_source_summary(
            FakeEngine(),
            reference_now="2026-08-13",
            target_date="2026-08-13",
        )
        self.assertNotEqual(next_day["source_upper_bound_date"], summary["source_upper_bound_date"])
        self.assertEqual(next_day["watermark"], summary["watermark"])

    def test_schedule_feature_store_refresh_skips_when_source_is_current(self):
        source_summary = {"watermark": "sha1:abc"}
        state = {
            "status": "ready",
            "active_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "active_feature_state_version": "sha1:state",
            "active_source_data_watermark": "sha1:abc",
        }
        with mock.patch.object(api_ia, "get_feature_store_engine", return_value=object()), \
             mock.patch.object(api_ia, "build_feature_store_source_summary", return_value=source_summary), \
             mock.patch.object(api_ia, "read_feature_store_state", return_value=state), \
             mock.patch.object(api_ia, "refresh_feature_store_singleflight") as refresh_mock:
            result = api_ia.schedule_feature_store_refresh_if_needed(reason="startup")

        self.assertEqual(result["status"], "ready")
        self.assertTrue(result["skipped"])
        self.assertEqual(result["reason"], "already_current")
        refresh_mock.assert_not_called()

    def test_schedule_feature_store_refresh_recovers_expired_building_state(self):
        source_summary = {"watermark": "sha1:new"}
        stale_state = {
            "status": "building",
            "rebuild_started_at": "2026-08-01T00:00:00",
            "active_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "active_feature_state_version": "sha1:old",
            "active_source_data_watermark": "sha1:old",
        }

        with (
            mock.patch.object(
                api_ia,
                "get_feature_store_engine",
                return_value=object()
            ),
            mock.patch.object(
                api_ia,
                "build_feature_store_source_summary",
                return_value=source_summary
            ),
            mock.patch.object(
                api_ia,
                "read_feature_store_state",
                return_value=stale_state
            ),
            mock.patch.object(
                api_ia,
                "feature_store_build_expired",
                return_value=True
            ),
            mock.patch.object(
                api_ia,
                "refresh_feature_store_singleflight",
                return_value={
                    "status": "building",
                    "reason": "startup"
                }
            ) as refresh_mock
        ):
            result = api_ia.schedule_feature_store_refresh_if_needed(
                reason="startup"
            )

        self.assertEqual(result["status"], "building")
        refresh_mock.assert_called_once()

    def test_prediction_uses_covered_snapshot_without_waiting_for_daily_refresh(self):
        source_summary = {
            "watermark": "sha1:new-day",
            "source_max_date": "2026-08-16",
            "serving_horizon_end_date": "2026-12-14",
        }
        state = {
            "status": "ready",
            "active_feature_schema_version": FEATURE_SCHEMA_VERSION,
            "active_feature_state_version": "sha1:old-state",
            "active_source_data_watermark": "sha1:previous-day",
            "active_source_max_date": "2026-08-15",
            "active_source_summary": {
                "serving_horizon_end_date": "2026-12-13"
            },
        }

        api_ia.prediction_history_source = (
            "canonical_feature_store"
        )

        with (
            mock.patch.object(
                api_ia,
                "get_feature_store_engine",
                return_value=object()
            ),
            mock.patch.object(
                api_ia,
                "build_feature_store_source_summary",
                return_value=source_summary
            ),
            mock.patch.object(
                api_ia,
                "read_feature_store_state",
                return_value=state
            ),
            mock.patch.object(
                api_ia,
                "refresh_feature_store_singleflight",
                return_value={
                    "status": "building",
                    "reason": (
                        "prediction_request_stale_snapshot"
                    )
                }
            ) as refresh_mock,
            mock.patch.object(
                api_ia,
                "load_prediction_history",
                return_value=pd.DataFrame()
            )
        ):
            result = (
                api_ia.ensure_feature_store_ready_for_target_date(
                    "2026-08-17"
                )
            )

        self.assertEqual(result["status"], "ready_stale")
        self.assertEqual(
            result["effective_cutoff"],
            "2026-08-15"
        )
        self.assertEqual(
            result["warning"],
            "canonical_feature_store_refresh_scheduled"
        )
        refresh_mock.assert_called_once_with(
            reason="prediction_request_stale_snapshot",
            force=False,
            wait=False,
            target_date="2026-08-17"
        )

    def test_refresh_feature_store_singleflight_wait_reuses_inflight_thread(self):
        active_thread = mock.Mock()
        active_thread.is_alive.side_effect = [True, True, False]
        api_ia.feature_store_refresh_thread = active_thread
        api_ia.feature_store_refresh_last_result = {"status": "ready", "reason": "background"}

        with mock.patch.object(api_ia, "_feature_store_refresh_worker") as worker_mock:
            result = api_ia.refresh_feature_store_singleflight(reason="prediction_request", wait=True)

        active_thread.join.assert_called_once_with(timeout=api_ia.FEATURE_STORE_BUILD_TIMEOUT_SECONDS)
        worker_mock.assert_not_called()
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["reason"], "background")

    def test_predict_route_uses_preferences_for_request_cutoff(self):
        scored_candidates = pd.DataFrame([
            {
                "client_code": "00158",
                "Prob_achat": 12.5,
                "Prob_modele": 14.0,
                "Habit_score": 40.0,
                "Recency_score": 42.0,
                "Pred_ca_if_buy": 44.7,
                "Pred_qte_if_buy": 9.6,
                "Prix_pred": 7.0,
                "Vn_predit": 5.59,
                "Qte_predite": 0.8,
                "Confidence": 65.0,
                "Cadence_score": 55.0,
                "Basket_fit_score": 60.0,
                "Score": 41.0,
                "VIP": 40,
            }
        ])
        scoring_result = {
            "date_str": "2026-08-12",
            "clients_du_jour": scored_candidates,
            "history_meta": {
                "history_source": "canonical_feature_store",
                "history_cutoff_date": "2026-08-11",
            },
            "filtered_clients": scored_candidates,
            "selected_limit": 1,
            "selected_commercials": ["1"],
            "budget_meta": {},
        }
        expected_preferences = pd.DataFrame([
            {"client_code": "00158", "produit_nom": "LBEN 430 GR", "produit_code": "BR010124", "qte_moyenne": 2.0}
        ])
        captured = {}

        def fake_dashboard_output(filtered_clients, selected_limit, selected_commercials, preferences_frame=None):
            captured["preferences_frame"] = preferences_frame.copy() if preferences_frame is not None else None
            return {
                "filtered_head": filtered_clients.head(selected_limit).copy(),
                "predictions": {
                    "00158": {
                        "score": 41.0,
                        "confidence": 65.0,
                        "vip": 40,
                        "qte": 1,
                        "chiffre": 5.59,
                        "ca_if_buy": 44.7,
                        "qte_if_buy": 9.6,
                        "details": {"LBEN 430 GR": 1},
                        "prix_moyen": 5.59,
                        "prob_achat": 12.5,
                        "prob_modele": 14.0,
                        "habit_score": 40.0,
                        "recency_score": 42.0,
                        "cadence_score": 55.0,
                        "basket_fit_score": 60.0,
                        "commercial_scores": {"1": 100.0},
                        "best_commercial": "1",
                    }
                }
            }

        with api_ia.app.test_request_context(
            "/api/predict",
            method="POST",
            json={"date": "2026-08-12", "commercials": ["1"]},
        ), mock.patch.object(api_ia, "build_scored_prediction_candidates", return_value=scoring_result), \
             mock.patch.object(api_ia, "get_preferences_frame_for_cutoff", return_value=expected_preferences) as prefs_mock, \
             mock.patch.object(api_ia, "build_dashboard_prediction_output", side_effect=fake_dashboard_output), \
             mock.patch.object(api_ia, "finalize_prediction_response", side_effect=lambda _data, payload, status_code=200: (payload, status_code)):
            payload, status_code = api_ia.predict_tournee()

        self.assertEqual(status_code, 200)
        prefs_mock.assert_called_once_with("2026-08-11", engine=api_ia.feature_store_engine)
        self.assertIsNotNone(captured.get("preferences_frame"))
        pd.testing.assert_frame_equal(
            captured["preferences_frame"].reset_index(drop=True),
            expected_preferences.reset_index(drop=True),
        )
        self.assertEqual(payload["status"], "success")
        self.assertEqual(payload["meta"]["history_cutoff_date"], "2026-08-11")

    def test_persist_feature_store_snapshot_commits_large_frames_in_multiple_batches(self):
        engine = self._create_feature_store_engine()
        self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(1, day="2026-08-10", client_start=1),
            {
                "watermark": "sha1:old",
                "source_max_date": "2026-08-10",
                "serving_horizon_end_date": "2026-12-09",
            },
            reason="seed_old",
        )

        commit_count = {"value": 0}

        @event.listens_for(engine, "commit")
        def _count_commits(_connection):
            commit_count["value"] += 1

        original_append = feature_store_module._append_feature_store_rows_batch
        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "FEATURE_STORE_INSERT_BATCH_SIZE", 2), \
             mock.patch.object(feature_store_module, "FEATURE_STORE_CLEANUP_BATCH_SIZE", 2), \
             mock.patch.object(feature_store_module, "_append_feature_store_rows_batch", wraps=original_append) as append_mock:
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": self._build_feature_rows(5, day="2026-08-11", client_start=200)},
                {
                    "watermark": "sha1:new",
                    "source_max_date": "2026-08-11",
                    "serving_horizon_end_date": "2026-12-10",
                },
                reason="batched_refresh",
            )

            state = feature_store_module.read_feature_store_state(engine)

        self.assertEqual(append_mock.call_count, 3)
        self.assertGreaterEqual(commit_count["value"], 4)
        self.assertEqual(state["active_feature_state_version"], persisted["feature_state_version"])
        loaded_rows = pd.read_sql("SELECT * FROM nomadis_client_feature_store", engine)
        self.assertEqual(len(loaded_rows), 5)

    def test_persist_feature_store_snapshot_switches_only_after_complete_insert_success(self):
        engine = self._create_feature_store_engine()
        old_persisted = self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(1, day="2026-08-10", client_start=10),
            {
                "watermark": "sha1:old",
                "source_max_date": "2026-08-10",
                "serving_horizon_end_date": "2026-12-09",
            },
            reason="seed_old",
        )
        new_source_summary = {
            "watermark": "sha1:new",
            "source_max_date": "2026-08-11",
            "serving_horizon_end_date": "2026-12-10",
        }
        new_features = self._build_feature_rows(5, day="2026-08-11", client_start=300)
        expected_new_version = feature_store_module.build_feature_store_state_version(new_source_summary)
        original_activate = feature_store_module._activate_feature_store_version

        def _assert_before_switch(*args, **kwargs):
            state_before_switch = feature_store_module.read_feature_store_state(engine)
            self.assertEqual(
                state_before_switch["active_feature_state_version"],
                old_persisted["feature_state_version"],
            )
            new_version_rows = pd.read_sql(
                "SELECT COUNT(*) AS row_count FROM nomadis_client_feature_store WHERE feature_state_version = ?",
                engine,
                params=(expected_new_version,),
            )
            self.assertEqual(int(new_version_rows.iloc[0]["row_count"]), len(new_features))
            return original_activate(*args, **kwargs)

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "FEATURE_STORE_INSERT_BATCH_SIZE", 2), \
             mock.patch.object(feature_store_module, "_activate_feature_store_version", side_effect=_assert_before_switch):
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": new_features},
                new_source_summary,
                reason="switch_after_success",
            )

            state = feature_store_module.read_feature_store_state(engine)
        self.assertEqual(state["active_feature_state_version"], persisted["feature_state_version"])

    def test_persist_feature_store_snapshot_failure_mid_insert_keeps_old_active_version(self):
        engine = self._create_feature_store_engine()
        old_persisted = self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(1, day="2026-08-10", client_start=20),
            {
                "watermark": "sha1:old",
                "source_max_date": "2026-08-10",
                "serving_horizon_end_date": "2026-12-09",
            },
            reason="seed_old",
        )
        new_source_summary = {
            "watermark": "sha1:failure",
            "source_max_date": "2026-08-11",
            "serving_horizon_end_date": "2026-12-10",
        }
        expected_new_version = feature_store_module.build_feature_store_state_version(new_source_summary)
        original_append = feature_store_module._append_feature_store_rows_batch
        append_call_count = {"value": 0}

        def _flaky_append(batch_engine, batch):
            append_call_count["value"] += 1
            if append_call_count["value"] == 2:
                raise RuntimeError("simulated batch failure")
            return original_append(batch_engine, batch)

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "FEATURE_STORE_INSERT_BATCH_SIZE", 2), \
             mock.patch.object(feature_store_module, "_append_feature_store_rows_batch", side_effect=_flaky_append):
            with self.assertRaisesRegex(RuntimeError, "simulated batch failure"):
                persist_feature_store_snapshot(
                    engine,
                    {"features": self._build_feature_rows(5, day="2026-08-11", client_start=400)},
                    new_source_summary,
                    reason="mid_insert_failure",
                )

            state = feature_store_module.read_feature_store_state(engine)
            active_rows, active_state = load_active_feature_store_frame(engine)

        self.assertEqual(
            state["active_feature_state_version"],
            old_persisted["feature_state_version"],
        )
        self.assertEqual(active_state["active_feature_state_version"], old_persisted["feature_state_version"])
        self.assertEqual(len(active_rows), 1)
        partial_rows = pd.read_sql(
            "SELECT COUNT(*) AS row_count FROM nomadis_client_feature_store WHERE feature_state_version = ?",
            engine,
            params=(expected_new_version,),
        )
        self.assertEqual(int(partial_rows.iloc[0]["row_count"]), 2)

    def test_load_active_feature_store_frame_reads_new_active_version_after_batched_persist(self):
        engine = self._create_feature_store_engine()
        self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(1, day="2026-08-10", client_start=30),
            {
                "watermark": "sha1:old",
                "source_max_date": "2026-08-10",
                "serving_horizon_end_date": "2026-12-09",
            },
            reason="seed_old",
        )

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "FEATURE_STORE_INSERT_BATCH_SIZE", 2):
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": self._build_feature_rows(4, day="2026-08-11", client_start=500)},
                {
                    "watermark": "sha1:active",
                    "source_max_date": "2026-08-11",
                    "serving_horizon_end_date": "2026-12-10",
                },
                reason="load_active_after_success",
            )

            active_rows, state = load_active_feature_store_frame(engine)
        self.assertEqual(state["active_feature_state_version"], persisted["feature_state_version"])
        self.assertEqual(len(active_rows), 4)
        self.assertIn("history_date", active_rows.columns)

    def test_persist_feature_store_snapshot_does_not_rewrite_rows_when_target_version_is_already_active(self):
        engine = self._create_feature_store_engine()
        source_summary = {
            "watermark": "sha1:same",
            "source_max_date": "2026-08-11",
            "serving_horizon_end_date": "2026-12-10",
        }
        initial_persisted = self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(2, day="2026-08-11", client_start=600),
            source_summary,
            reason="seed_same_version",
        )
        original_rows = pd.read_sql(
            "SELECT client_code, date_doc, feature_state_version FROM nomadis_client_feature_store ORDER BY client_code, date_doc",
            engine,
        )

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "_append_feature_store_rows_batch") as append_mock, \
             mock.patch.object(feature_store_module, "_delete_feature_store_version_rows_in_batches") as delete_mock:
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": self._build_feature_rows(2, day="2026-08-11", client_start=600)},
                source_summary,
                reason="same_version_refresh",
            )

        append_mock.assert_not_called()
        deleted_versions = [call.args[1] for call in delete_mock.call_args_list]
        self.assertNotIn(initial_persisted["feature_state_version"], deleted_versions)
        reloaded_rows = pd.read_sql(
            "SELECT client_code, date_doc, feature_state_version FROM nomadis_client_feature_store ORDER BY client_code, date_doc",
            engine,
        )
        pd.testing.assert_frame_equal(original_rows, reloaded_rows)
        self.assertEqual(persisted["feature_state_version"], initial_persisted["feature_state_version"])

    def test_persist_feature_store_snapshot_cleanup_failure_after_activation_keeps_ready_state(self):
        engine = self._create_feature_store_engine()
        self._persist_snapshot_for_test(
            engine,
            self._build_feature_rows(1, day="2026-08-10", client_start=700),
            {
                "watermark": "sha1:old",
                "source_max_date": "2026-08-10",
                "serving_horizon_end_date": "2026-12-09",
            },
            reason="seed_old",
        )
        source_summary = {
            "watermark": "sha1:cleanup",
            "source_max_date": "2026-08-11",
            "serving_horizon_end_date": "2026-12-10",
        }

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True), \
             mock.patch.object(feature_store_module, "_cleanup_inactive_feature_store_versions", side_effect=RuntimeError("simulated cleanup failure")):
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": self._build_feature_rows(3, day="2026-08-11", client_start=800)},
                source_summary,
                reason="cleanup_failure_after_activation",
            )
            state = feature_store_module.read_feature_store_state(engine)
            active_rows, active_state = load_active_feature_store_frame(engine)

        self.assertEqual(state["status"], "ready")
        self.assertEqual(state["active_feature_state_version"], persisted["feature_state_version"])
        self.assertEqual(active_state["status"], "ready")
        self.assertEqual(active_state["active_feature_state_version"], persisted["feature_state_version"])
        self.assertEqual(len(active_rows), 3)

    def test_persist_feature_store_snapshot_handles_duplicate_columns(self):
        engine = create_engine("sqlite:///:memory:")
        with engine.begin() as connection:
            connection.exec_driver_sql("""
                CREATE TABLE nomadis_client_feature_store (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    feature_state_version TEXT NOT NULL,
                    feature_schema_version TEXT NOT NULL,
                    source_data_watermark TEXT NOT NULL,
                    source_max_date TEXT,
                    computed_at TEXT,
                    client_code TEXT NOT NULL,
                    date_doc TEXT NOT NULL,
                    region TEXT,
                    delegation TEXT,
                    routing_code TEXT,
                    home_commercial TEXT,
                    potentiel REAL,
                    ca_jour REAL,
                    qte_jour REAL,
                    docs_jour REAL,
                    line_items_jour REAL,
                    product_refs_jour REAL,
                    achat_target INTEGER,
                    jour_semaine INTEGER,
                    day_of_month INTEGER,
                    week_of_month INTEGER,
                    days_to_month_end INTEGER,
                    is_month_start INTEGER,
                    is_month_end INTEGER,
                    nbr_visites_hist REAL,
                    nbr_visites_jour REAL,
                    days_since_last_order REAL,
                    vente_last REAL,
                    qte_last REAL,
                    docs_last REAL,
                    line_items_last REAL,
                    product_refs_last REAL,
                    vente_avg_3 REAL,
                    qte_avg_3 REAL,
                    docs_avg_3 REAL,
                    line_items_avg_3 REAL,
                    product_refs_avg_3 REAL,
                    ca_last_7d REAL,
                    ca_last_30d REAL,
                    ca_last_60d REAL,
                    ca_last_90d REAL,
                    qte_last_7d REAL,
                    qte_last_30d REAL,
                    qte_last_60d REAL,
                    qte_last_90d REAL,
                    docs_last_30d REAL,
                    docs_last_90d REAL,
                    line_items_last_30d REAL,
                    line_items_last_90d REAL,
                    product_refs_last_30d REAL,
                    product_refs_last_90d REAL,
                    orders_last_7d REAL,
                    orders_last_30d REAL,
                    orders_last_60d REAL,
                    orders_last_90d REAL,
                    avg_ca_per_order_90d REAL,
                    avg_qte_per_order_90d REAL,
                    avg_docs_per_order_90d REAL,
                    avg_line_items_per_order_90d REAL,
                    avg_product_refs_per_order_90d REAL,
                    weekday_purchase_rate REAL,
                    days_since_last_same_weekday_order REAL,
                    days_between_last_orders REAL,
                    avg_days_between_orders_5 REAL,
                    order_gap_ratio REAL,
                    recent_ca_trend REAL,
                    recent_qte_trend REAL,
                    avg_price_hist REAL,
                    month INTEGER,
                    created_at TEXT,
                    updated_at TEXT
                )
            """)
            connection.exec_driver_sql("""
                CREATE TABLE nomadis_feature_store_state (
                    state_key TEXT PRIMARY KEY,
                    active_feature_schema_version TEXT,
                    active_feature_state_version TEXT,
                    active_source_data_watermark TEXT,
                    active_source_max_date TEXT,
                    active_row_count INTEGER,
                    active_client_count INTEGER,
                    active_computed_at TEXT,
                    active_source_summary_json TEXT,
                    status TEXT NOT NULL DEFAULT 'missing',
                    rebuild_reason TEXT,
                    rebuild_started_at TEXT,
                    last_completed_at TEXT,
                    error_message TEXT
                )
            """)
            connection.exec_driver_sql("""
                INSERT INTO nomadis_feature_store_state (state_key, status)
                VALUES ('active', 'missing')
            """)
        features = pd.DataFrame([
            {
                "client_code": "00158",
                "date": pd.Timestamp("2026-08-11"),
                "region": "GT",
                "delegation": "Ariana",
                "routing_code": "1",
                "home_commercial": "1",
                "potentiel": 12.0,
                "vente_nette": 44.7,
                "qte_totale": 9.6,
                "achat_target": 1,
                "jour_semaine": 2,
                "day_of_month": 11,
                "week_of_month": 2,
                "days_to_month_end": 20,
                "is_month_start": 0,
                "is_month_end": 0,
                "nbr_visites_hist": 8,
                "nbr_visites_jour": 4,
                "days_since_last_order": 1,
                "vente_last": 233.013,
                "qte_last": 24,
                "docs_last": 1,
                "line_items_last": 2,
                "product_refs_last": 2,
                "vente_avg_3": 163.0,
                "qte_avg_3": 12.0,
                "docs_avg_3": 1.0,
                "line_items_avg_3": 2.0,
                "product_refs_avg_3": 2.0,
                "ca_last_7d": 233.013,
                "ca_last_30d": 233.013,
                "ca_last_60d": 233.013,
                "ca_last_90d": 233.013,
                "qte_last_7d": 24.0,
                "qte_last_30d": 24.0,
                "qte_last_60d": 24.0,
                "qte_last_90d": 24.0,
                "docs_last_30d": 1.0,
                "docs_last_90d": 1.0,
                "line_items_last_30d": 2.0,
                "line_items_last_90d": 2.0,
                "product_refs_last_30d": 2.0,
                "product_refs_last_90d": 2.0,
                "orders_last_7d": 1.0,
                "orders_last_30d": 1.0,
                "orders_last_60d": 1.0,
                "orders_last_90d": 1.0,
                "avg_ca_per_order_90d": 233.013,
                "avg_qte_per_order_90d": 24.0,
                "avg_docs_per_order_90d": 1.0,
                "avg_line_items_per_order_90d": 2.0,
                "avg_product_refs_per_order_90d": 2.0,
                "weekday_purchase_rate": 0.5,
                "days_since_last_same_weekday_order": 7.0,
                "days_between_last_orders": 7.0,
                "avg_days_between_orders_5": 7.0,
                "order_gap_ratio": 1.0,
                "recent_ca_trend": 0.1,
                "recent_qte_trend": 0.1,
                "avg_price_hist": 7.35,
                "month": 8,
            }
        ])
        features["potentiel_duplicate"] = features["potentiel"]
        features = features.rename(columns={"potentiel_duplicate": "potentiel"})
        source_summary = {
            "watermark": "sha1:abc",
            "source_max_date": "2026-08-11",
        }

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True):
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": features},
                source_summary,
                reason="unit_test",
            )
        state = pd.read_sql("SELECT * FROM nomadis_feature_store_state WHERE state_key = 'active'", engine)
        loaded_rows = pd.read_sql("SELECT * FROM nomadis_client_feature_store", engine)

        self.assertEqual(persisted["row_count"], 1)
        self.assertEqual(state.iloc[0]["status"], "ready")
        self.assertEqual(len(loaded_rows), 1)
        self.assertEqual(str(loaded_rows.iloc[0]["client_code"]).strip(), "00158")

    def test_persist_feature_store_snapshot_keeps_00152_and_152_distinct(self):
        engine = self._create_feature_store_engine()
        features = self._build_feature_rows(2, day="2026-08-11", client_start=152)
        features.loc[0, "client_code"] = "00152"
        features.loc[1, "client_code"] = "152"
        features.loc[:, "date"] = pd.Timestamp("2026-08-11")

        with mock.patch("nomadis_feature_store.ensure_feature_store_tables", autospec=True):
            persisted = persist_feature_store_snapshot(
                engine,
                {"features": features},
                {
                    "watermark": "sha1:distinct-client-codes",
                    "source_max_date": "2026-08-11",
                    "serving_horizon_end_date": "2026-12-10",
                },
                reason="distinct_client_codes",
            )

            active_rows, active_state = load_active_feature_store_frame(engine)

        self.assertEqual(persisted["row_count"], 2)
        self.assertEqual(active_state["active_feature_state_version"], persisted["feature_state_version"])
        self.assertEqual(set(active_rows["client_code"].astype(str)), {"00152", "152"})

    def test_dashboard_output_keeps_00152_and_152_distinct(self):
        filtered_clients = pd.DataFrame([
            {
                "client_code": "00152",
                "Score": 81.0,
                "Confidence": 73.0,
                "VIP": 60,
                "Qte_predite": 5.0,
                "Vn_predit": 250.0,
                "Pred_ca_if_buy": 312.0,
                "Pred_qte_if_buy": 7.0,
                "Prob_achat": 80.0,
                "Prob_modele": 78.0,
                "Habit_score": 50.0,
                "Recency_score": 30.0,
                "Cadence_score": 40.0,
                "Basket_fit_score": 20.0,
                "home_commercial": "C01",
                "Prix_pred": 50.0,
            },
            {
                "client_code": "152",
                "Score": 62.0,
                "Confidence": 66.0,
                "VIP": 42,
                "Qte_predite": 3.0,
                "Vn_predit": 120.0,
                "Pred_ca_if_buy": 150.0,
                "Pred_qte_if_buy": 4.0,
                "Prob_achat": 62.0,
                "Prob_modele": 61.0,
                "Habit_score": 25.0,
                "Recency_score": 18.0,
                "Cadence_score": 22.0,
                "Basket_fit_score": 12.0,
                "home_commercial": "C02",
                "Prix_pred": 40.0,
            },
        ])
        preferences_frame = pd.DataFrame([
            {"client_code": "00152", "produit_nom": "Chips", "produit_code": "P1", "qte_moyenne": 5.0},
            {"client_code": "152", "produit_nom": "Biscuits", "produit_code": "P2", "qte_moyenne": 3.0},
        ])

        original_model_affectation = api_ia.model_affectation
        api_ia.model_affectation = None
        try:
            result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=2,
                selected_commercials=[],
                preferences_frame=preferences_frame,
            )
        finally:
            api_ia.model_affectation = original_model_affectation

        self.assertEqual(set(result["predictions"].keys()), {"00152", "152"})
        self.assertIn("Chips", result["predictions"]["00152"]["details"])
        self.assertIn("Biscuits", result["predictions"]["152"]["details"])

    def test_dashboard_output_keeps_clients_without_positive_recommended_basket(self):
        filtered_clients = pd.DataFrame([
            {
                "client_code": "00158",
                "Score": 41.0,
                "Confidence": 65.0,
                "VIP": 40,
                "Qte_predite": 0.8,
                "Vn_predit": 5.59,
                "Pred_ca_if_buy": 44.7,
                "Pred_qte_if_buy": 9.6,
                "Prob_achat": 12.5,
                "Prob_modele": 14.0,
                "Habit_score": 40.0,
                "Recency_score": 42.0,
                "Cadence_score": 55.0,
                "Basket_fit_score": 60.0,
                "home_commercial": "1",
                "Prix_pred": 5.59,
            }
        ])
        empty_preferences = pd.DataFrame(columns=["client_code", "produit_nom", "produit_code", "qte_moyenne"])

        original_model_affectation = api_ia.model_affectation
        api_ia.model_affectation = None
        try:
            result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=1,
                selected_commercials=[],
                preferences_frame=empty_preferences,
            )
        finally:
            api_ia.model_affectation = original_model_affectation

        # The client is kept (its predicted CA/proba are still valid info) even though the
        # per-product basket couldn't be built for lack of any known product preference.
        self.assertEqual(set(result["predictions"].keys()), {"00158"})
        prediction = result["predictions"]["00158"]
        self.assertEqual(prediction["qte"], 0)
        self.assertEqual(prediction["details"], {})
        self.assertEqual(prediction["basket_allocation_status"], "no_product_preferences")
        self.assertEqual(prediction["chiffre"], 5.59)

    def test_dashboard_output_global_rounding_avoids_fractional_all_zero_collapse(self):
        filtered_clients = pd.DataFrame([
            {
                "client_id": "204",
                "client_code": "00204",
                "Score": 88.0,
                "Confidence": 71.0,
                "VIP": 60,
                "Qte_predite": 0.38,
                "Vn_predit": 38.0,
                "Pred_ca_if_buy": 100.0,
                "Pred_qte_if_buy": 4.0,
                "Prob_achat": 35.0,
                "Prob_modele": 33.0,
                "Habit_score": 44.0,
                "Recency_score": 40.0,
                "Cadence_score": 55.0,
                "Basket_fit_score": 61.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
            {
                "client_id": "205",
                "client_code": "00205",
                "Score": 83.0,
                "Confidence": 68.0,
                "VIP": 55,
                "Qte_predite": 0.27,
                "Vn_predit": 27.0,
                "Pred_ca_if_buy": 90.0,
                "Pred_qte_if_buy": 3.0,
                "Prob_achat": 30.0,
                "Prob_modele": 29.0,
                "Habit_score": 41.0,
                "Recency_score": 39.0,
                "Cadence_score": 52.0,
                "Basket_fit_score": 54.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
            {
                "client_id": "206",
                "client_code": "00206",
                "Score": 79.0,
                "Confidence": 67.0,
                "VIP": 52,
                "Qte_predite": 0.18,
                "Vn_predit": 18.0,
                "Pred_ca_if_buy": 80.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 24.0,
                "Prob_modele": 23.0,
                "Habit_score": 36.0,
                "Recency_score": 35.0,
                "Cadence_score": 47.0,
                "Basket_fit_score": 49.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
            {
                "client_id": "207",
                "client_code": "00207",
                "Score": 76.0,
                "Confidence": 66.0,
                "VIP": 49,
                "Qte_predite": 0.17,
                "Vn_predit": 17.0,
                "Pred_ca_if_buy": 75.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 22.0,
                "Prob_modele": 21.0,
                "Habit_score": 34.0,
                "Recency_score": 33.0,
                "Cadence_score": 44.0,
                "Basket_fit_score": 45.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
        ])
        preferences_frame = pd.DataFrame([
            {"client_code": "00204", "produit_nom": "P204", "produit_code": "P204", "qte_moyenne": 1.0},
            {"client_code": "00205", "produit_nom": "P205", "produit_code": "P205", "qte_moyenne": 1.0},
            {"client_code": "00206", "produit_nom": "P206", "produit_code": "P206", "qte_moyenne": 1.0},
            {"client_code": "00207", "produit_nom": "P207", "produit_code": "P207", "qte_moyenne": 1.0},
        ])

        original_model_affectation = api_ia.model_affectation
        api_ia.model_affectation = None
        try:
            first_result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=4,
                selected_commercials=[],
                preferences_frame=preferences_frame,
            )
            second_result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=4,
                selected_commercials=[],
                preferences_frame=preferences_frame,
            )
        finally:
            api_ia.model_affectation = original_model_affectation

        allocated_total = sum(item["qte"] for item in first_result["predictions"].values())
        expected_total = round(float(filtered_clients["Qte_predite"].sum()))

        self.assertEqual(first_result["predictions"], second_result["predictions"])
        self.assertTrue(first_result["predictions"])
        self.assertEqual(allocated_total, expected_total)
        self.assertLessEqual(allocated_total, expected_total)
        # All 4 clients are kept (predicted CA/proba stays valid info) even though the global
        # rounding only has budget to allocate a whole unit to the top one.
        self.assertEqual(
            set(first_result["predictions"].keys()),
            {"00204", "00205", "00206", "00207"}
        )
        self.assertEqual(first_result["predictions"]["00204"]["qte"], 1)
        for client_code in ("00205", "00206", "00207"):
            prediction = first_result["predictions"][client_code]
            self.assertEqual(prediction["qte"], 0)
            self.assertEqual(prediction["basket_allocation_status"], "quantity_rounds_to_zero")

    def test_dashboard_output_global_rounding_tie_break_uses_canonical_client_id(self):
        filtered_clients = pd.DataFrame([
            {
                "client_id": "12",
                "client_code": "00152",
                "Score": 80.0,
                "Confidence": 70.0,
                "VIP": 50,
                "Qte_predite": 0.5,
                "Vn_predit": 20.0,
                "Pred_ca_if_buy": 40.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 20.0,
                "Prob_modele": 20.0,
                "Habit_score": 20.0,
                "Recency_score": 20.0,
                "Cadence_score": 20.0,
                "Basket_fit_score": 20.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
            {
                "client_id": "11",
                "client_code": "152",
                "Score": 80.0,
                "Confidence": 70.0,
                "VIP": 50,
                "Qte_predite": 0.5,
                "Vn_predit": 20.0,
                "Pred_ca_if_buy": 40.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 20.0,
                "Prob_modele": 20.0,
                "Habit_score": 20.0,
                "Recency_score": 20.0,
                "Cadence_score": 20.0,
                "Basket_fit_score": 20.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
        ])

        allocations, allocated_total = api_ia.allocate_dashboard_client_quantities(filtered_clients)

        self.assertEqual(allocated_total, 1)
        self.assertEqual(allocations, {"152": 1})

    def test_dashboard_output_global_rounding_stays_empty_when_global_sum_rounds_to_zero(self):
        filtered_clients = pd.DataFrame([
            {
                "client_id": "301",
                "client_code": "00301",
                "Score": 70.0,
                "Confidence": 60.0,
                "VIP": 40,
                "Qte_predite": 0.17,
                "Vn_predit": 17.0,
                "Pred_ca_if_buy": 60.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 18.0,
                "Prob_modele": 18.0,
                "Habit_score": 20.0,
                "Recency_score": 20.0,
                "Cadence_score": 20.0,
                "Basket_fit_score": 20.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
            {
                "client_id": "302",
                "client_code": "00302",
                "Score": 69.0,
                "Confidence": 60.0,
                "VIP": 40,
                "Qte_predite": 0.12,
                "Vn_predit": 12.0,
                "Pred_ca_if_buy": 55.0,
                "Pred_qte_if_buy": 2.0,
                "Prob_achat": 16.0,
                "Prob_modele": 16.0,
                "Habit_score": 20.0,
                "Recency_score": 19.0,
                "Cadence_score": 19.0,
                "Basket_fit_score": 19.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
        ])
        preferences_frame = pd.DataFrame([
            {"client_code": "00301", "produit_nom": "P301", "produit_code": "P301", "qte_moyenne": 1.0},
            {"client_code": "00302", "produit_nom": "P302", "produit_code": "P302", "qte_moyenne": 1.0},
        ])

        original_model_affectation = api_ia.model_affectation
        api_ia.model_affectation = None
        try:
            result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=2,
                selected_commercials=[],
                preferences_frame=preferences_frame,
            )
        finally:
            api_ia.model_affectation = original_model_affectation

        self.assertEqual(round(float(filtered_clients["Qte_predite"].sum())), 0)
        # Both clients are kept (predicted CA/proba stays valid info) even though the global
        # sum rounds to 0 units, so no per-product basket can be allocated to either.
        self.assertEqual(set(result["predictions"].keys()), {"00301", "00302"})
        for client_code in ("00301", "00302"):
            prediction = result["predictions"][client_code]
            self.assertEqual(prediction["qte"], 0)
            self.assertEqual(prediction["details"], {})
            self.assertEqual(prediction["basket_allocation_status"], "quantity_rounds_to_zero")

    def test_dashboard_output_global_rounding_preserves_existing_integer_quantities(self):
        filtered_clients = pd.DataFrame([
            {
                "client_id": "401",
                "client_code": "00401",
                "Score": 82.0,
                "Confidence": 72.0,
                "VIP": 61,
                "Qte_predite": 2.0,
                "Vn_predit": 40.0,
                "Pred_ca_if_buy": 50.0,
                "Pred_qte_if_buy": 3.0,
                "Prob_achat": 50.0,
                "Prob_modele": 49.0,
                "Habit_score": 40.0,
                "Recency_score": 35.0,
                "Cadence_score": 45.0,
                "Basket_fit_score": 42.0,
                "home_commercial": "1",
                "Prix_pred": 20.0,
            },
            {
                "client_id": "402",
                "client_code": "00402",
                "Score": 78.0,
                "Confidence": 70.0,
                "VIP": 57,
                "Qte_predite": 1.0,
                "Vn_predit": 10.0,
                "Pred_ca_if_buy": 20.0,
                "Pred_qte_if_buy": 1.0,
                "Prob_achat": 50.0,
                "Prob_modele": 48.0,
                "Habit_score": 30.0,
                "Recency_score": 28.0,
                "Cadence_score": 33.0,
                "Basket_fit_score": 31.0,
                "home_commercial": "1",
                "Prix_pred": 10.0,
            },
        ])
        preferences_frame = pd.DataFrame([
            {"client_code": "00401", "produit_nom": "P401", "produit_code": "P401", "qte_moyenne": 2.0},
            {"client_code": "00402", "produit_nom": "P402", "produit_code": "P402", "qte_moyenne": 1.0},
        ])

        original_model_affectation = api_ia.model_affectation
        api_ia.model_affectation = None
        try:
            result = api_ia.build_dashboard_prediction_output(
                filtered_clients,
                selected_limit=2,
                selected_commercials=[],
                preferences_frame=preferences_frame,
            )
        finally:
            api_ia.model_affectation = original_model_affectation

        self.assertEqual(result["predictions"]["00401"]["qte"], 2)
        self.assertEqual(result["predictions"]["00402"]["qte"], 1)
        self.assertEqual(sum(item["qte"] for item in result["predictions"].values()), 3)


class FeatureStoreSourceSummaryQueryFilterTest(unittest.TestCase):
    def test_source_summary_query_uses_shared_sales_document_policy(self):
        captured = {}
        fake_row = {
            "source_max_date": date(2026, 8, 11),
            "txn_count": 1,
            "client_count": 1,
            "txn_day_count": 1,
            "total_net_amount": 10.0,
            "max_doc_code": "FAC0001",
        }

        class FakeResult:
            def mappings(self):
                return self

            def first(self):
                return fake_row

        class FakeConnection:
            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc_val, exc_tb):
                return False

            def execute(self, statement, params):
                captured["sql"] = str(statement)
                captured["params"] = dict(params)
                return FakeResult()

        class FakeEngine:
            def connect(self):
                return FakeConnection()

        summary = build_feature_store_source_summary(
            FakeEngine(),
            reference_now="2026-08-12",
            target_date="2026-08-12",
        )

        expected_policy = build_valid_sales_document_filters("e", "c")
        self.assertIn(expected_policy, captured["sql"])
        self.assertIn("JOIN clients c ON e.client_code = c.code", captured["sql"])
        self.assertEqual(captured["params"]["source_upper_bound"], "2026-08-11")
        self.assertEqual(summary["source_max_date"], "2026-08-11")


if __name__ == "__main__":
    unittest.main()
