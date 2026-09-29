import sys
import unittest
from pathlib import Path

import pandas as pd


API_DIR = Path(__file__).resolve().parents[1]
if str(API_DIR) not in sys.path:
    sys.path.insert(0, str(API_DIR))

from nomadis_feature_engineering import (  # noqa: E402
    apply_raw_value_caps,
    build_feature_panel_from_raw,
    compute_raw_value_caps,
    convert_base_dataset_to_raw,
)


BIG_ORDER_DATE = pd.Timestamp('2026-03-10')


def build_base_rows():
    """Deux clients qui achetent tous les 2 jours ; le client BIG passe une commande
    exceptionnelle (100x la normale) le 10/03."""
    rows = []
    for client_code in ('00001', 'BIG'):
        for date in pd.date_range('2026-01-01', '2026-04-30', freq='2D'):
            exceptional = client_code == 'BIG' and date == BIG_ORDER_DATE
            rows.append({
                'client_code': client_code,
                'date_doc': date,
                'region': 'Tunis',
                'delegation': 'Centre',
                'routing_code': 'R1',
                'home_commercial': 'VL1900',
                'potentiel': 1,
                'ca_jour': 20000.0 if exceptional else 200.0,
                'qte_jour': 1000.0 if exceptional else 10.0,
                'docs_jour': 1,
                'line_items_jour': 3,
                'product_refs_jour': 3,
            })
    return pd.DataFrame(rows)


class OutlierCapsTests(unittest.TestCase):
    def test_exceptional_purchase_day_stays_a_purchase_with_a_capped_amount(self):
        raw = convert_base_dataset_to_raw(build_base_rows())
        caps = compute_raw_value_caps(convert_base_dataset_to_raw(build_base_rows(), apply_caps=False))

        big_day = raw[(raw['client_code'] == 'BIG') & (raw['date'] == BIG_ORDER_DATE)]

        self.assertEqual(len(big_day), 1, "la grosse commande ne doit plus etre supprimee")
        self.assertAlmostEqual(float(big_day['vente_nette'].iloc[0]), float(caps['ca_cap']))
        self.assertLess(float(big_day['vente_nette'].iloc[0]), 20000.0)
        self.assertAlmostEqual(float(big_day['qte_totale'].iloc[0]), float(caps['qte_cap']))

    def test_panel_labels_the_exceptional_day_as_a_purchase_and_keeps_it_in_history(self):
        features = build_feature_panel_from_raw(convert_base_dataset_to_raw(build_base_rows()))
        big_client = features[features['client_code'] == 'BIG'].set_index('date')

        self.assertEqual(int(big_client.loc[BIG_ORDER_DATE, 'achat_target']), 1)
        next_purchase_day = BIG_ORDER_DATE + pd.Timedelta(days=2)
        # La commande du 10/03 est la "derniere commande" vue le 12/03.
        self.assertEqual(int(big_client.loc[next_purchase_day, 'days_since_last_order']), 2)
        self.assertAlmostEqual(
            float(big_client.loc[next_purchase_day, 'vente_last']),
            float(big_client.loc[BIG_ORDER_DATE, 'vente_nette']),
        )

    def test_normal_days_are_untouched(self):
        raw = convert_base_dataset_to_raw(build_base_rows())
        normal = raw[~((raw['client_code'] == 'BIG') & (raw['date'] == BIG_ORDER_DATE))]

        self.assertTrue((normal['vente_nette'] == 200.0).all())
        self.assertTrue((normal['qte_totale'] == 10.0).all())

    def test_caps_are_not_lowered_by_applying_them_twice(self):
        uncapped = convert_base_dataset_to_raw(build_base_rows(), apply_caps=False)
        caps = compute_raw_value_caps(uncapped)
        capped_once = apply_raw_value_caps(uncapped, caps)
        capped_twice = apply_raw_value_caps(capped_once, caps)

        pd.testing.assert_frame_equal(capped_once, capped_twice)
        self.assertEqual(len(capped_once), len(uncapped))


if __name__ == '__main__':
    unittest.main()
