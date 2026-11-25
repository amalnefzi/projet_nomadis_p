import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np
import pandas as pd


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

import api_ia  # noqa: E402
from nomadis_feature_engineering import (  # noqa: E402
    blend_expected_quantity,
    get_assignment_dataset_query,
    get_base_dataset_query,
    get_preferences_query,
)
from nomadis_model_strategy import (  # noqa: E402
    build_historical_baselines,
    choose_strategy,
    chronological_date_split_mask,
    compute_mean_correction_factor,
    compute_regression_metrics,
    resolve_target_mean_correction,
    load_strategy,
    resolve_effective_target_choice,
    resolve_target_choice,
    resolve_target_constant,
)


class _StaticClassifier:
    def __init__(self, probability):
        self.probability = float(probability)

    def predict_proba(self, frame):
        return np.tile([1.0 - self.probability, self.probability], (len(frame), 1))


class _StaticRegressor:
    def __init__(self, prediction):
        self.prediction = float(prediction)

    def predict(self, frame):
        return np.full(len(frame), np.log1p(self.prediction), dtype=float)


class ChronologicalDateSplitTest(unittest.TestCase):
    def test_split_never_shares_a_day_between_train_and_test(self):
        # 10 jours x 7 lignes : la ligne a 80% tombe au milieu du jour 9.
        dates = pd.Series(pd.date_range("2026-01-01", periods=10, freq="D").repeat(7))
        mask = chronological_date_split_mask(dates, 0.8)
        train_days = set(dates[mask])
        test_days = set(dates[~mask])
        self.assertFalse(train_days & test_days)
        self.assertLess(max(train_days), min(test_days))
        self.assertEqual(len(test_days), 2)

    def test_split_ignores_input_order_and_time_of_day(self):
        dates = pd.Series(pd.to_datetime([
            "2026-01-03 10:00", "2026-01-01 00:00", "2026-01-02 00:00", "2026-01-03 08:00", "2026-01-02 17:00",
        ]))
        mask = chronological_date_split_mask(dates, 0.8)
        self.assertEqual(mask.tolist(), [False, True, True, False, True])

    def test_dominant_first_day_goes_to_train(self):
        dates = pd.Series(pd.to_datetime(["2026-01-01"] * 9 + ["2026-01-02"]))
        mask = chronological_date_split_mask(dates, 0.8)
        self.assertEqual(int(mask.sum()), 9)

    def test_empty_input(self):
        self.assertEqual(len(chronological_date_split_mask([], 0.8)), 0)


class MeanCorrectionTest(unittest.TestCase):
    def test_factor_restores_the_mean_of_a_median_like_prediction(self):
        rng = np.random.default_rng(0)
        actual = np.expm1(rng.normal(4.0, 0.8, 5000))
        median_like = np.full(actual.shape, np.expm1(4.0))
        correction = compute_mean_correction_factor(actual, median_like)
        self.assertEqual(correction["status"], "ok")
        self.assertGreater(correction["factor"], 1.2)
        self.assertAlmostEqual((median_like * correction["factor"]).mean(), actual.mean(), delta=actual.mean() * 0.001)

    def test_factor_is_clipped_and_needs_enough_rows(self):
        clipped = compute_mean_correction_factor(np.full(100, 10.0), np.full(100, 1.0))
        self.assertEqual(clipped["status"], "clipped")
        self.assertEqual(clipped["factor"], 1.6)
        few = compute_mean_correction_factor([10.0, 20.0], [5.0, 5.0])
        self.assertEqual(few["factor"], 1.0)
        self.assertEqual(few["status"], "insufficient_data")

    def test_resolve_defaults_to_one(self):
        self.assertEqual(resolve_target_mean_correction({}, "ca_if_buy"), 1.0)
        self.assertEqual(resolve_target_mean_correction({"targets": {"ca_if_buy": {"mean_correction_factor": "x"}}}, "ca_if_buy"), 1.0)
        self.assertEqual(resolve_target_mean_correction({"targets": {"ca_if_buy": {"mean_correction_factor": 1.24}}}, "ca_if_buy"), 1.24)
        self.assertEqual(resolve_target_mean_correction({"targets": {"ca_if_buy": {"mean_correction_factor": 9}}}, "ca_if_buy"), 1.6)


class ModelStrategyTest(unittest.TestCase):
    def test_regression_metrics_report_explicit_fields_only(self):
        metrics = compute_regression_metrics([0.0, 10.0, 20.0], [0.0, 8.0, 25.0])

        self.assertEqual(set(metrics.keys()), {"r2", "mae", "mape"})
        self.assertAlmostEqual(metrics["mae"], 2.3333, places=4)
        self.assertAlmostEqual(metrics["mape"], 22.5, places=1)

    def test_strategy_selection_prefers_baseline_when_mae_is_lower(self):
        selection = choose_strategy(
            {"r2": -0.32, "mae": 14.0, "mape": 79.3},
            {"r2": 0.05, "mae": 8.5, "mape": 40.0},
        )

        self.assertEqual(selection["selected"], "baseline_history")
        self.assertEqual(selection["selection_metric"], "mae")

    def test_strategy_falls_back_to_constant_when_both_are_worse_than_the_mean(self):
        # modele R2 -1.4, baseline R2 -4.3 : les deux sont pires qu'un simple constant.
        selection = choose_strategy(
            {"r2": -1.42, "mae": 19.9, "mape": 71.3},
            {"r2": -4.33, "mae": 27.0, "mape": 90.6},
            constant_value=42.5,
        )
        self.assertEqual(selection["selected"], "constant")
        self.assertEqual(selection["constant_value"], 42.5)
        self.assertEqual(selection["rejected_choice"], "model")

    def test_strategy_keeps_model_when_r2_is_non_negative(self):
        selection = choose_strategy(
            {"r2": 0.12, "mae": 8.0, "mape": 40.0},
            {"r2": 0.05, "mae": 9.0, "mape": 45.0},
            constant_value=42.5,
        )
        self.assertEqual(selection["selected"], "model")

    def test_resolve_effective_target_choice_serve_guard_on_negative_r2(self):
        strategy = {"targets": {
            "ca_if_buy": {"selected": "model", "model_metrics": {"r2": 0.12}},
            "qte_if_buy": {"selected": "model", "model_metrics": {"r2": -0.10}},
            "price_if_buy": {"selected": "model", "model_metrics": {"r2": -0.28}},
            "custom_floor": {"selected": "model", "model_metrics": {"r2": -0.4}, "serve_r2_floor": -1.0},
            "already_baseline": {"selected": "baseline_history", "model_metrics": {"r2": -0.9}},
        }}
        self.assertEqual(resolve_effective_target_choice(strategy, "ca_if_buy"), "model")
        self.assertEqual(resolve_effective_target_choice(strategy, "qte_if_buy"), "constant")
        self.assertEqual(resolve_effective_target_choice(strategy, "price_if_buy"), "constant")
        self.assertEqual(resolve_effective_target_choice(strategy, "custom_floor"), "model")
        self.assertEqual(resolve_effective_target_choice(strategy, "already_baseline"), "baseline_history")

    def test_build_budget_reconciliation_meta_never_mutates_predictions(self):
        predictions = pd.DataFrame({
            "Vn_predit": [100.0, 200.0],
            "Qte_predite": [5.0, 8.0],
            "Prob_achat": [40.0, 60.0],
        })
        snapshot = predictions.copy(deep=True)
        meta = api_ia.build_budget_reconciliation_meta(predictions, {
            "budget_reason": "ok",
            "expected_total_ca": 60.0,
            "expected_total_qte": 4.0,
            "expected_buyers_estimate": 0.5,
        })
        pd.testing.assert_frame_equal(predictions, snapshot)
        reconciliation = meta["budget_reconciliation"]
        self.assertFalse(reconciliation["scaling_applied"])
        self.assertTrue(reconciliation["anchor_available"])
        self.assertEqual(reconciliation["predicted_total_ca"], 300.0)
        self.assertEqual(reconciliation["ca_ratio_vs_anchor"], 5.0)

    def test_resolve_target_choice_and_constant_accept_constant(self):
        strategy = {"targets": {"qte_if_buy": {"selected": "constant", "constant_value": 7.25}}}
        self.assertEqual(resolve_target_choice(strategy, "qte_if_buy"), "constant")
        self.assertEqual(resolve_target_constant(strategy, "qte_if_buy"), 7.25)
        self.assertEqual(resolve_target_constant(strategy, "missing", default=1.0), 1.0)

    def test_load_strategy_reads_persisted_target_choices(self):
        payload = {
            "strategy_version": 1,
            "selection_metric": "mae",
            "targets": {
                "ca_if_buy": {"selected": "baseline_history"},
                "qte_if_buy": {"selected": "model"},
                "price_if_buy": {"selected": "baseline_history"},
            },
        }

        with tempfile.TemporaryDirectory() as tmp_dir:
            strategy_path = Path(tmp_dir) / "model_strategy.json"
            strategy_path.write_text(json.dumps(payload), encoding="utf8")
            loaded = load_strategy(tmp_dir)

        self.assertEqual(loaded["targets"]["ca_if_buy"]["selected"], "baseline_history")
        self.assertEqual(loaded["targets"]["qte_if_buy"]["selected"], "model")
        self.assertEqual(loaded["targets"]["price_if_buy"]["selected"], "baseline_history")

    def test_api_scoring_uses_persisted_baseline_strategy(self):
        candidate_row = {column: 0.0 for column in api_ia.FEATURE_COLUMNS_BASE}
        candidate_row.update({
            "client_code": "00158",
            "region": "GT",
            "delegation": "Ariana",
            "routing_code": "1",
            "home_commercial": "C01",
            "avg_ca_per_order_90d": 50.0,
            "avg_qte_per_order_90d": 7.0,
            "avg_price_hist": 10.0,
            "nbr_visites_hist": 8.0,
            "nbr_visites_jour": 4.0,
            "weekday_purchase_rate": 0.5,
            "days_since_last_order": 7.0,
            "days_since_last_same_weekday_order": 7.0,
            "recent_ca_trend": 0.1,
            "recent_qte_trend": 0.1,
            "avg_days_between_orders_5": 7.0,
            "order_gap_ratio": 1.0,
            "jour_semaine": 0,
        })
        candidates = pd.DataFrame([candidate_row])

        original_strategy = api_ia.model_strategy
        original_model_achat = api_ia.model_achat
        original_model_ca = api_ia.model_ca
        original_model_qte = api_ia.model_qte
        original_model_price = api_ia.model_price
        original_feature_columns = api_ia.feature_columns
        original_df_master = api_ia.df_master

        api_ia.model_strategy = {
            "targets": {
                "ca_if_buy": {"selected": "baseline_history"},
                "qte_if_buy": {"selected": "baseline_history"},
                "price_if_buy": {"selected": "baseline_history"},
            }
        }
        api_ia.model_achat = _StaticClassifier(0.8)
        api_ia.model_ca = _StaticRegressor(5.0)
        api_ia.model_qte = _StaticRegressor(0.2)
        api_ia.model_price = _StaticRegressor(1.5)
        api_ia.feature_columns = list(api_ia.build_features(candidates).columns)
        api_ia.df_master = candidates.copy()

        try:
            with mock.patch.object(api_ia, "select_prediction_candidates", return_value=(candidates.copy(), {
                "history_source": "canonical_feature_store",
                "history_cutoff_date": "2026-08-22",
                "history_candidates_count": 1,
            })), mock.patch.object(api_ia, "estimate_daily_budget", return_value={
                "budget_reason": "ok",
                "expected_buyers_estimate": 1,
                "expected_total_ca": 40.0,
                "expected_total_qte": 8.0,
            }):
                result = api_ia.build_scored_prediction_candidates({"date": "2026-08-23"})
        finally:
            api_ia.model_strategy = original_strategy
            api_ia.model_achat = original_model_achat
            api_ia.model_ca = original_model_ca
            api_ia.model_qte = original_model_qte
            api_ia.model_price = original_model_price
            api_ia.feature_columns = original_feature_columns
            api_ia.df_master = original_df_master

        scored = result["clients_du_jour"].iloc[0]
        self.assertEqual(result["strategy_meta"]["ca_if_buy"], "baseline_history")
        self.assertEqual(result["strategy_meta"]["qte_if_buy"], "baseline_history")
        self.assertEqual(result["strategy_meta"]["price_if_buy"], "baseline_history")
        self.assertAlmostEqual(float(scored["Pred_ca_if_buy"]), 50.0, places=4)
        self.assertAlmostEqual(float(scored["Pred_qte_if_buy"]), 7.0, places=4)
        self.assertAlmostEqual(float(scored["Prix_pred"]), 10.0, places=4)

    def test_client_codes_scope_restricts_candidate_pool_before_ranking(self):
        # Repro du bug reel : un commercial dont TOUS les clients ont des scores modestes
        # face au reste de l'entreprise se retrouvait avec AUCUNE prediction, car
        # /api/predict classait TOUS les candidats de l'entreprise et ne renvoyait que le
        # top global. En passant client_codes, le classement se fait desormais SUR le
        # portefeuille demande.
        base_row = {column: 0.0 for column in api_ia.FEATURE_COLUMNS_BASE}
        base_row.update({
            "region": "GT", "delegation": "Ariana", "routing_code": "1", "home_commercial": "C01",
            "avg_ca_per_order_90d": 50.0, "avg_qte_per_order_90d": 7.0, "avg_price_hist": 10.0,
            "nbr_visites_hist": 8.0, "nbr_visites_jour": 4.0, "weekday_purchase_rate": 0.5,
            "days_since_last_order": 7.0, "days_since_last_same_weekday_order": 7.0,
            "recent_ca_trend": 0.1, "recent_qte_trend": 0.1, "avg_days_between_orders_5": 7.0,
            "order_gap_ratio": 1.0, "jour_semaine": 0,
        })
        candidates = pd.DataFrame([
            {**base_row, "client_code": "00158"},
            {**base_row, "client_code": "00999"},
        ])

        original_model_achat = api_ia.model_achat
        original_model_ca = api_ia.model_ca
        original_model_qte = api_ia.model_qte
        original_model_price = api_ia.model_price
        original_feature_columns = api_ia.feature_columns
        original_df_master = api_ia.df_master

        api_ia.model_achat = _StaticClassifier(0.5)
        api_ia.model_ca = _StaticRegressor(5.0)
        api_ia.model_qte = _StaticRegressor(0.2)
        api_ia.model_price = _StaticRegressor(1.5)
        api_ia.feature_columns = list(api_ia.build_features(candidates).columns)
        api_ia.df_master = candidates.copy()

        try:
            with mock.patch.object(api_ia, "select_prediction_candidates", return_value=(candidates.copy(), {
                "history_source": "canonical_feature_store",
                "history_cutoff_date": "2026-08-22",
                "history_candidates_count": 2,
            })), mock.patch.object(api_ia, "estimate_daily_budget", return_value={"budget_reason": "no_daily_history_before_target"}):
                unscoped = api_ia.build_scored_prediction_candidates({"date": "2026-08-23"})
                scoped = api_ia.build_scored_prediction_candidates({"date": "2026-08-23", "client_codes": ["00158"]})
        finally:
            api_ia.model_achat = original_model_achat
            api_ia.model_ca = original_model_ca
            api_ia.model_qte = original_model_qte
            api_ia.model_price = original_model_price
            api_ia.feature_columns = original_feature_columns
            api_ia.df_master = original_df_master

        self.assertEqual(len(unscoped["clients_du_jour"]), 2)
        self.assertEqual(len(scoped["clients_du_jour"]), 1)
        self.assertEqual(scoped["clients_du_jour"].iloc[0]["client_code"], "00158")
        self.assertEqual(scoped["history_meta"]["history_candidates_count"], 1)

    def test_blend_expected_quantity_does_not_force_minimum_quantity(self):
        blended = blend_expected_quantity(
            np.array([0.0]),
            np.array([0.0]),
            np.array([0.2]),
            np.array([1.0]),
            np.array([10.0]),
        )

        self.assertEqual(float(blended[0]), 0.0)

    def test_historical_feature_store_queries_keep_text_and_standard_str_to_date(self):
        train_auto_source = (API_DIR / "train_auto.py").read_text(encoding="utf8")
        feature_source = (API_DIR / "nomadis_feature_engineering.py").read_text(encoding="utf8")

        self.assertIn("pd.read_sql(text(get_base_dataset_query()), engine)", train_auto_source)
        self.assertIn("pd.read_sql(text(get_assignment_dataset_query()), engine)", train_auto_source)
        self.assertIn("pd.read_sql(text(query_prefs), engine)", train_auto_source)
        self.assertNotIn("%%Y", feature_source)
        # Les deux formats de date de l'ERP (avec et sans heure) sont lus, dans chaque requete.
        for query in (get_base_dataset_query(), get_assignment_dataset_query(), get_preferences_query('2026-10-21')):
            self.assertIn("STR_TO_DATE(e.date, '%Y-%m-%d %H:%i:%s')", query)
            self.assertIn("STR_TO_DATE(e.date, '%Y-%m-%d')", query)
            self.assertNotIn("__DOCUMENT_DATE__", query)
            self.assertNotIn("__HISTORY_START__", query)

    def test_history_start_date_limits_every_training_query(self):
        with mock.patch.dict("os.environ", {"IA_HISTORY_START_DATE": "2025-12-01"}):
            self.assertIn("AND DATE(d.date_valide) >= '2025-12-01'", get_base_dataset_query())
            self.assertIn("AND DATE(t.date_valide) >= '2025-12-01'", get_assignment_dataset_query())
            self.assertIn("AND DATE(t.date_valide) >= '2025-12-01'", get_preferences_query('2026-10-21'))
        with mock.patch.dict("os.environ", {"IA_HISTORY_START_DATE": ""}):
            self.assertNotIn(">= '2025-12-01'", get_base_dataset_query())
        with mock.patch.dict("os.environ", {"IA_HISTORY_START_DATE": "01/12/2025"}):
            with self.assertRaises(RuntimeError):
                get_base_dataset_query()


if __name__ == "__main__":
    unittest.main()
