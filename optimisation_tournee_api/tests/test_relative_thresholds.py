import json
import math
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

import api_ia  # noqa: E402
from nomadis_model_strategy import (  # noqa: E402
    lift_signal,
    load_strategy,
    resolve_prediction_reference,
    save_strategy,
)


REFERENCE = {"purchase_probability_pct": 2.5, "expected_ca": 6.0}


def priority_row(prob_achat, prob_modele, vn=10.0):
    return {
        'Vn_predit': vn,
        'Prob_achat': prob_achat,
        'Prob_modele': prob_modele,
        'Habit_score': 40.0,
        'Recency_score': 40.0,
        'order_gap_ratio': 1.0,
        'days_since_last_order': 7.0,
        'avg_days_between_orders_5': 7.0,
        'Pred_ca_if_buy': 200.0,
        'avg_ca_per_order_90d': 200.0,
        'orders_last_90d': 6.0,
    }


class LiftSignalTests(unittest.TestCase):
    def test_signal_scale(self):
        self.assertEqual(lift_signal(0, 2.5), 0.0)
        self.assertAlmostEqual(lift_signal(2.5, 2.5), math.log(2) / math.log(11))
        self.assertAlmostEqual(lift_signal(7.5, 2.5), math.log(4) / math.log(11))
        self.assertEqual(lift_signal(25, 2.5), 1.0)
        self.assertEqual(lift_signal(80, 2.5), 1.0)

    def test_invalid_inputs_give_no_signal(self):
        for value, reference in ((None, 2.5), ('x', 2.5), (5, 0), (5, None), (-1, 2.5)):
            self.assertEqual(lift_signal(value, reference), 0.0)


class ReferenceLoadingTests(unittest.TestCase):
    def test_reference_block_survives_load_strategy(self):
        with tempfile.TemporaryDirectory() as tmp:
            save_strategy(tmp, {"strategy_version": 1, "reference": {**REFERENCE, "rows": 100}})
            self.assertEqual(resolve_prediction_reference(load_strategy(tmp)), REFERENCE)

    def test_missing_or_invalid_reference_means_legacy_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, 'model_strategy.json').write_text(json.dumps({"strategy_version": 1}), encoding='utf8')
            self.assertIsNone(resolve_prediction_reference(load_strategy(tmp)))
        self.assertIsNone(resolve_prediction_reference({"reference": {"purchase_probability_pct": 0, "expected_ca": 5}}))
        self.assertIsNone(resolve_prediction_reference({"reference": {"purchase_probability_pct": 2}}))
        self.assertIsNone(resolve_prediction_reference(None))


class DashboardThresholdTests(unittest.TestCase):
    def test_legacy_model_keeps_fixed_thresholds(self):
        self.assertEqual(api_ia.resolve_dashboard_selection_defaults(None), (20.0, 12.0))

    def test_learned_reference_gives_relative_thresholds(self):
        min_prob, min_vn = api_ia.resolve_dashboard_selection_defaults(REFERENCE)
        self.assertAlmostEqual(min_prob, 2.5)
        self.assertAlmostEqual(min_vn, 3.0)


class PriorityScoreTests(unittest.TestCase):
    def test_legacy_score_is_unchanged_without_reference(self):
        row = priority_row(30.0, 30.0)
        self.assertEqual(
            api_ia.compute_priority_score(row, 100.0),
            api_ia.compute_priority_score(row, 100.0, None),
        )

    def test_realistic_probabilities_still_separate_clients(self):
        average = api_ia.compute_priority_score(priority_row(2.5, 2.5), 100.0, REFERENCE)
        strong = api_ia.compute_priority_score(priority_row(7.5, 7.5), 100.0, REFERENCE)
        self.assertGreater(strong - average, 5.0)
        # Sans reference, 2.5% vs 7.5% "sur 100" ne pesait presque rien.
        legacy_gap = (
            api_ia.compute_priority_score(priority_row(7.5, 7.5), 100.0)
            - api_ia.compute_priority_score(priority_row(2.5, 2.5), 100.0)
        )
        self.assertGreater(strong - average, legacy_gap)

    def test_score_is_scale_invariant_with_its_reference(self):
        # Un modele dont toutes les probas sont 10x plus grandes (et donc sa moyenne aussi)
        # doit classer les clients exactement pareil : c'est ce qui rend les seuils portables.
        scaled_reference = {**REFERENCE, "purchase_probability_pct": 25.0}
        self.assertEqual(
            api_ia.compute_priority_score(priority_row(5.0, 5.0), 100.0, REFERENCE),
            api_ia.compute_priority_score(priority_row(50.0, 50.0), 100.0, scaled_reference),
        )


class StabilizedProbabilityTests(unittest.TestCase):
    def test_calibrated_model_probability_is_served_as_is(self):
        with mock.patch.object(api_ia, '_purchase_calibration_applied', return_value=True):
            self.assertEqual(api_ia.stabilize_purchase_probability(3.2, 45.0, 60.0, 70.0, 150.0), 3.2)

    def test_raw_model_keeps_the_historical_blend(self):
        with mock.patch.object(api_ia, '_purchase_calibration_applied', return_value=False):
            blended = api_ia.stabilize_purchase_probability(30.0, 45.0, 60.0, 70.0, 150.0)
        self.assertNotEqual(blended, 30.0)


if __name__ == '__main__':
    unittest.main()
