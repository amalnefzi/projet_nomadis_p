import sys
import unittest
from pathlib import Path

import numpy as np


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from nomadis_model_strategy import check_final_refit_consistency  # noqa: E402


rng = np.random.default_rng(42)
VALIDATED = rng.random(2000) * 0.06            # probas du modele d'examen (80%)
PURCHASES = (rng.random(2000) < VALIDATED).astype(int)
VALIDATED_CA = rng.random(300) * 200 + 60


def check(final_probabilities, final_all=None, final_ca=None):
    return check_final_refit_consistency(
        validated_probabilities=VALIDATED,
        final_probabilities=final_probabilities,
        final_probabilities_all=final_probabilities if final_all is None else final_all,
        actual_purchases_all=PURCHASES,
        validated_ca_if_buy=VALIDATED_CA,
        final_ca_if_buy=VALIDATED_CA * 1.05 if final_ca is None else final_ca,
    )


class FinalRefitConsistencyTests(unittest.TestCase):
    def test_final_model_close_to_the_validated_one_is_accepted(self):
        # Le modele final a appris un peu plus (periode recente) : legeres differences.
        final = np.clip(VALIDATED * 1.08 + rng.normal(0, 0.002, VALIDATED.size), 1e-6, 1)
        result = check(final)
        self.assertTrue(result['passed'], result)
        self.assertEqual(result['failed_checks'], [])

    def test_final_model_predicting_far_too_many_buyers_is_rejected(self):
        # Ex. un retour accidentel de scale_pos_weight : probas x10.
        result = check(np.clip(VALIDATED * 10, 0, 1))
        self.assertFalse(result['passed'])
        self.assertIn('buyers_ratio', result['failed_checks'])
        self.assertIn('mean_probability_ratio', result['failed_checks'])

    def test_final_model_ranking_clients_differently_is_rejected(self):
        shuffled = rng.permutation(VALIDATED)  # memes niveaux, classement sans rapport
        result = check(shuffled)
        self.assertFalse(result['passed'])
        self.assertIn('rank_correlation', result['failed_checks'])

    def test_final_ca_model_drifting_is_rejected(self):
        result = check(VALIDATED * 1.02, final_ca=VALIDATED_CA * 3)
        self.assertFalse(result['passed'])
        self.assertEqual(result['failed_checks'], ['ca_median_ratio'])

    def test_degenerate_inputs_never_pass(self):
        result = check_final_refit_consistency([], [], [], [], [], [])
        self.assertFalse(result['passed'])



class ProductionDataCutoffTests(unittest.TestCase):
    def test_refit_production_exposes_its_learning_horizon(self):
        from nomadis_model_strategy import resolve_production_data_cutoff
        cutoff = resolve_production_data_cutoff({"final_model": {"refit_on_full_data": True, "data_cutoff": "2026-09-28"}})
        self.assertEqual(cutoff.date().isoformat(), "2026-09-28")

    def test_legacy_production_without_final_model_uses_the_shared_holdout(self):
        from nomadis_model_strategy import resolve_production_data_cutoff
        self.assertIsNone(resolve_production_data_cutoff({"strategy_version": 1}))
        self.assertIsNone(resolve_production_data_cutoff(None))
        self.assertIsNone(resolve_production_data_cutoff({"final_model": {"data_cutoff": "pas une date"}}))

    def test_final_model_block_survives_load_strategy(self):
        import tempfile
        from nomadis_model_strategy import load_strategy, resolve_production_data_cutoff, save_strategy
        with tempfile.TemporaryDirectory() as tmp:
            save_strategy(tmp, {"strategy_version": 1, "final_model": {"refit_on_full_data": True, "data_cutoff": "2026-09-20"}})
            self.assertEqual(resolve_production_data_cutoff(load_strategy(tmp)).date().isoformat(), "2026-09-20")


if __name__ == '__main__':
    unittest.main()
