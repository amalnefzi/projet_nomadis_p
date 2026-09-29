import json
import sys
import tempfile
import unittest
from pathlib import Path


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from nomadis_model_strategy import (  # noqa: E402
    compute_promotion_classifier_metrics,
    compute_promotion_regression_metrics,
    load_strategy,
    save_strategy,
)


class PromotionMetricsTests(unittest.TestCase):
    def test_classifier_metrics_expose_fields_used_by_the_node_promotion_policy(self):
        metrics = compute_promotion_classifier_metrics([0, 0, 1, 1], [0.1, 0.4, 0.35, 0.8])

        self.assertEqual(metrics["comparable_count"], 4)
        self.assertEqual(metrics["positive_count"], 2)
        self.assertEqual(metrics["negative_count"], 2)
        self.assertAlmostEqual(metrics["auc"], 0.75)
        self.assertIsNotNone(metrics["logloss"])

    def test_better_probabilities_have_lower_logloss(self):
        truth = [0, 0, 1, 1]
        sharp = compute_promotion_classifier_metrics(truth, [0.05, 0.1, 0.9, 0.95])
        vague = compute_promotion_classifier_metrics(truth, [0.45, 0.5, 0.5, 0.55])

        self.assertLess(sharp["logloss"], vague["logloss"])

    def test_single_class_holdout_has_no_auc_but_keeps_logloss(self):
        metrics = compute_promotion_classifier_metrics([1, 1, 1], [0.7, 0.8, 0.9])

        self.assertIsNone(metrics["auc"])
        self.assertIsNotNone(metrics["logloss"])

    def test_regression_metrics(self):
        metrics = compute_promotion_regression_metrics([100, 50, 200], [80, 90, 170])

        self.assertEqual(metrics["comparable_count"], 3)
        self.assertAlmostEqual(metrics["mae"], 30.0)
        # erreurs -20, +40, -30 -> sqrt((400 + 1600 + 900) / 3)
        self.assertAlmostEqual(metrics["rmse"], (2900 / 3) ** 0.5, places=4)
        self.assertAlmostEqual(metrics["bias"], -3.333333, places=5)

    def test_empty_inputs_are_reported_as_no_evidence(self):
        self.assertEqual(compute_promotion_classifier_metrics([], [])["comparable_count"], 0)
        self.assertIsNone(compute_promotion_regression_metrics([], [])["mae"])


class LoadStrategyTests(unittest.TestCase):
    def test_purchase_calibration_flag_survives_load(self):
        with tempfile.TemporaryDirectory() as tmp:
            save_strategy(tmp, {
                "strategy_version": 1,
                "selection_metric": "mae",
                "purchase": {"metrics": {"auc": 0.88}, "calibration": {"applied": True, "method": "isotonic"}},
                "targets": {"ca_if_buy": {"selected": "baseline_history"}},
            })

            strategy = load_strategy(tmp)

        self.assertTrue(strategy["purchase"]["calibration"]["applied"])
        self.assertEqual(strategy["targets"]["ca_if_buy"]["selected"], "baseline_history")

    def test_strategy_without_purchase_block_stays_uncalibrated(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "model_strategy.json").write_text(json.dumps({"strategy_version": 1}), encoding="utf8")
            strategy = load_strategy(tmp)

        self.assertNotIn("purchase", strategy)


if __name__ == "__main__":
    unittest.main()
