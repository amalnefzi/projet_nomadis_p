import argparse
import os
import warnings
import json
from pathlib import Path

from dotenv import load_dotenv

load_dotenv()

import joblib
import numpy as np
import pandas as pd
from sklearn.metrics import accuracy_score, brier_score_loss
from sqlalchemy import create_engine, text
from xgboost import XGBClassifier, XGBRegressor
from nomadis_feature_store import (
    build_feature_store_source_summary,
    ensure_feature_store_tables,
    persist_feature_store_snapshot,
)
from nomadis_feature_engineering import (
    FEATURE_SCHEMA_VERSION,
    ASSIGNMENT_CATEGORICAL_COLUMNS,
    FEATURE_COLUMNS_BASE,
    MAIN_CATEGORICAL_COLUMNS,
    blend_expected_quantity,
    build_canonical_feature_bundle,
    build_assignment_feature_frame,
    build_dense_training_panel,
    build_feature_frame,
    build_recency_weights,
    convert_base_dataset_to_raw,
    drop_rows_after_cutoff,
    enrich_panel_features,
    fill_feature_defaults,
    get_assignment_dataset_query,
    get_base_dataset_query,
    get_mysql_url,
    get_preferences_query,
    normalize_base_dataset,
    resolve_data_cutoff_date,
    resolve_serving_data_upper_bound_date,
)
from nomadis_model_strategy import (
    build_historical_baselines,
    MIN_COMPARISON_PURCHASES,
    check_final_refit_consistency,
    choose_strategy,
    chronological_date_split_mask,
    compute_mean_correction_factor,
    compute_classifier_metrics,
    compute_promotion_classifier_metrics,
    compute_promotion_regression_metrics,
    compute_regression_metrics,
    load_strategy,
    resolve_effective_target_choice,
    resolve_production_data_cutoff,
    save_strategy,
)

warnings.filterwarnings('ignore')


def parse_args():
    parser = argparse.ArgumentParser(description="Entrainement complet des modeles IA Nomadis.")
    parser.add_argument(
        "--output-dir",
        default=".",
        help="Dossier ou ecrire les artefacts. Defaut: dossier courant (ecriture directe en production).",
    )
    parser.add_argument(
        "--production-dir",
        default=None,
        help="Dossier des modeles de production, evalues sur le meme jeu de test que le candidat.",
    )
    parser.add_argument(
        "--skip-final-refit",
        action="store_true",
        help="Ne pas reentrainer sur 100%% : servir le modele d'examen (80%%), comportement historique.",
    )
    parser.add_argument(
        "--result-json",
        default=None,
        help="Rapport JSON (metriques candidat vs production) pour la politique de promotion.",
    )
    return parser.parse_args()


ARGS = parse_args()
OUTPUT_DIR = Path(ARGS.output_dir).resolve()
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)


def output_path(file_name):
    return str(OUTPUT_DIR / file_name)


def evaluate_production_models(production_dir, x_test, y_purchase, positive_mask, y_ca, y_qte):
    """Evalue les modeles de production sur le jeu de test du candidat.

    Retourne None si la production n'a pas de modeles (premiere installation).
    Les colonnes du candidat sont realignees sur colonnes_ia.pkl de la production,
    exactement comme api_ia.build_features le fait au serving.
    """
    production_path = Path(production_dir)
    required_files = [
        'modele_nomadis_achat.pkl',
        'modele_nomadis_ca.pkl',
        'modele_nomadis_qte.pkl',
        'colonnes_ia.pkl',
    ]
    if any(not (production_path / file_name).exists() for file_name in required_files):
        return None

    production_columns = joblib.load(production_path / 'colonnes_ia.pkl')
    x_production = x_test.reindex(columns=production_columns, fill_value=0)
    purchase_prob = joblib.load(production_path / 'modele_nomadis_achat.pkl').predict_proba(x_production)[:, 1]
    x_production_positive = x_production[positive_mask]
    ca_pred = np.maximum(0.0, np.expm1(joblib.load(production_path / 'modele_nomadis_ca.pkl').predict(x_production_positive)))
    qte_pred = np.maximum(0.0, np.expm1(joblib.load(production_path / 'modele_nomadis_qte.pkl').predict(x_production_positive)))
    return {
        "purchase_probability": compute_promotion_classifier_metrics(y_purchase, purchase_prob),
        "ca_if_buy": compute_promotion_regression_metrics(y_ca, ca_pred),
        "quantity_if_buy": compute_promotion_regression_metrics(y_qte, qte_pred),
    }


print("Connexion a la base de donnees MySQL...")
engine = create_engine(get_mysql_url())
data_cutoff_date = resolve_data_cutoff_date()
serving_cutoff_date = pd.Timestamp(resolve_serving_data_upper_bound_date()).normalize()
print(f"[INFO] Date plafond d'entrainement: {data_cutoff_date.date().isoformat()}")
print(f"[INFO] Date plafond de serving: {serving_cutoff_date.date().isoformat()}")

print("Extraction du dataset brut nettoye (client + jour)...")
df_base = pd.read_sql(text(get_base_dataset_query()), engine)
df_base = drop_rows_after_cutoff(df_base, 'date_doc', data_cutoff_date, 'dataset brut journalier')
df_base = normalize_base_dataset(df_base)

if df_base.empty:
    raise RuntimeError("Aucune vente journaliere exploitable trouvee pour construire le dataset brut.")

df_base = df_base.sort_values(['client_code', 'date_doc']).reset_index(drop=True)
print(
    f"[OK] dataset brut journalier prepare avec {len(df_base)} lignes "
    f"et {df_base['client_code'].nunique()} clients."
)

# convert_base_dataset_to_raw plafonne deja les journees > p99 (meme regle que le feature
# store de serving). Ne pas refiltrer ici : un second p99 sur des donnees deja traitees
# supprimait ~1% de grosses commandes en plus, uniquement a l'entrainement.
df_raw = convert_base_dataset_to_raw(df_base)

if df_raw.empty:
    raise RuntimeError("Aucune vente exploitable trouvee pour entrainer l'IA.")

print(
    f"[OK] {len(df_raw)} journees d'achat conservees, plafonnees au p99 "
    f"(CA max {df_raw['vente_nette'].max():.2f}, QTE max {df_raw['qte_totale'].max():.0f})"
)

print("Construction du panel client x date pour le modele Achat...")
df_panel = build_dense_training_panel(df_raw)

print("Construction des features derivees depuis l'historique existant...")
df_ml = df_panel.groupby('client_code', group_keys=False).apply(enrich_panel_features).reset_index(drop=True)
df_ml = fill_feature_defaults(df_ml)
df_ml.rename(columns={'date': 'date_doc', 'vente_nette': 'ca_jour', 'qte_totale': 'qte_jour'}).to_csv(
    output_path('dataset_features_clients_jour.csv'),
    index=False
)
print("[OK] dataset_features_clients_jour.csv cree.")

daily_demand_history = (
    df_ml.groupby('date', as_index=False)
    .agg(
        total_ca=('vente_nette', 'sum'),
        total_qte=('qte_totale', 'sum'),
        buyers=('achat_target', 'sum'),
        active_clients=('client_code', 'nunique')
    )
    .rename(columns={'date': 'date_doc'})
)
daily_demand_history['jour_semaine'] = ((daily_demand_history['date_doc'].dt.weekday + 1) % 7).astype(int)
daily_demand_history.to_csv(output_path('daily_demand_history.csv'), index=False)
print("[OK] daily_demand_history.csv cree.")

feature_frame = build_feature_frame(df_ml)
saved_columns = list(feature_frame.columns)
joblib.dump(saved_columns, output_path('colonnes_ia.pkl'))

df_model = pd.concat([
    df_ml[['client_code', 'date', 'vente_nette', 'qte_totale', 'achat_target']].reset_index(drop=True),
    feature_frame.reset_index(drop=True)
], axis=1)
df_model = df_model.loc[:, ~df_model.columns.duplicated()].copy()

df_model = df_model.sort_values('date', kind='stable').reset_index(drop=True)
# Frontiere sur une DATE : une meme journee n'est jamais partagee entre train et test.
train_mask = chronological_date_split_mask(df_model['date'], 0.8)
train_df = df_model[train_mask].copy()
test_df = df_model[~train_mask].copy()

X_train = train_df[saved_columns].loc[:, ~train_df[saved_columns].columns.duplicated()].copy()
X_test = test_df[saved_columns].loc[:, ~test_df[saved_columns].columns.duplicated()].copy()
y_achat_train = train_df['achat_target']
y_achat_test = test_df['achat_target']
y_achat_train = y_achat_train.astype(int)
y_achat_test = y_achat_test.astype(int)
achat_positive_count = int(y_achat_train.sum())
achat_negative_count = int(len(y_achat_train) - achat_positive_count)
train_positive = train_df[train_df['achat_target'] == 1].copy()
test_positive = test_df[test_df['achat_target'] == 1].copy()

X_train_pos = train_positive[saved_columns].loc[:, ~train_positive[saved_columns].columns.duplicated()].copy()
X_test_pos = test_positive[saved_columns].loc[:, ~test_positive[saved_columns].columns.duplicated()].copy()
y_ca_train = train_positive['vente_nette']
y_ca_test = test_positive['vente_nette']
y_qte_train = train_positive['qte_totale']
y_qte_test = test_positive['qte_totale']
y_price_train = (train_positive['vente_nette'] / train_positive['qte_totale'].replace(0, np.nan)).fillna(0.5).clip(lower=0.5)
y_price_test = (test_positive['vente_nette'] / test_positive['qte_totale'].replace(0, np.nan)).fillna(0.5).clip(lower=0.5)
achat_train_weights = build_recency_weights(train_df['date'])
ca_train_weights = build_recency_weights(train_positive['date'])
qte_train_weights = build_recency_weights(train_positive['date'])
price_train_weights = build_recency_weights(train_positive['date'])

common_params = {
    'n_estimators': 350,
    'learning_rate': 0.05,
    'max_depth': 5,
    'subsample': 0.85,
    'colsample_bytree': 0.85,
    'min_child_weight': 2,
    'objective': 'reg:squarederror',
    'random_state': 42,
    'verbosity': 0
}

print("Entrainement du modele XGBoost Achat...")
print(
    f"[INFO] ACHAT train imbalance -> positives: {achat_positive_count} | "
    f"negatives: {achat_negative_count}"
)
# Pas de scale_pos_weight : il gonfle les probabilites par construction (x15 mesure),
# alors que tout l'aval les utilise comme de vraies probabilites (CA attendu = proba x CA,
# nombre d'acheteurs attendu = somme des probas). Sans lui, la logloss donne directement
# des probabilites realistes, SANS mettre de cote les 15% de ventes les plus recentes pour
# une calibration a part (qui coutait ~0.02 d'AUC). La calibration est MESUREE plus bas.
def new_purchase_model():
    # Memes reglages pour le modele d'examen (80%) et le modele final (100%).
    return XGBClassifier(
        n_estimators=300,
        learning_rate=0.05,
        max_depth=5,
        subsample=0.85,
        colsample_bytree=0.85,
        min_child_weight=2,
        objective='binary:logistic',
        eval_metric='logloss',
        random_state=42,
        verbosity=0,
    )


def new_regression_model():
    return XGBRegressor(**common_params)


def price_target(frame):
    return (frame['vente_nette'] / frame['qte_totale'].replace(0, np.nan)).fillna(0.5).clip(lower=0.5)


model_achat = new_purchase_model()
model_achat.fit(X_train, y_achat_train, sample_weight=achat_train_weights)

print("Entrainement du modele XGBoost CA...")
model_ca = new_regression_model()
model_ca.fit(X_train_pos, np.log1p(y_ca_train), sample_weight=ca_train_weights)

print("Entrainement du modele XGBoost Quantite...")
model_qte = new_regression_model()
model_qte.fit(X_train_pos, np.log1p(y_qte_train), sample_weight=qte_train_weights)

print("Entrainement du modele XGBoost Prix unitaire...")
model_price = new_regression_model()
model_price.fit(X_train_pos, np.log1p(y_price_train), sample_weight=price_train_weights)

pred_achat = model_achat.predict_proba(X_test)[:, 1]
test_positive_mask = test_df['achat_target'].to_numpy(dtype=int) == 1
test_baselines = build_historical_baselines(test_df)
test_positive_baselines = {
    target_name: values[test_positive_mask]
    for target_name, values in test_baselines.items()
}

pred_ca_all = np.maximum(0.0, np.expm1(model_ca.predict(X_test)))
pred_qte_all = np.maximum(0.0, np.expm1(model_qte.predict(X_test)))
pred_price_all = np.maximum(0.0, np.expm1(model_price.predict(X_test)))

pred_ca = pred_ca_all[test_positive_mask]
pred_qte = pred_qte_all[test_positive_mask]
pred_price = pred_price_all[test_positive_mask]

expected_ca_model_all = pred_achat * pred_ca_all
expected_ca_baseline_all = pred_achat * test_baselines['ca_if_buy']
expected_qte_model_all = blend_expected_quantity(
    pred_achat,
    pred_ca_all,
    pred_qte_all,
    pred_price_all,
    test_df['avg_price_hist'].to_numpy()
)
expected_qte_baseline_all = blend_expected_quantity(
    pred_achat,
    test_baselines['ca_if_buy'],
    test_baselines['qte_if_buy'],
    test_baselines['price_if_buy'],
    test_df['avg_price_hist'].to_numpy()
)

purchase_metrics = compute_classifier_metrics(y_achat_test, pred_achat)
ca_model_metrics = compute_regression_metrics(y_ca_test, pred_ca)
ca_baseline_metrics = compute_regression_metrics(y_ca_test, test_positive_baselines['ca_if_buy'])
qte_model_metrics = compute_regression_metrics(y_qte_test, pred_qte)
qte_baseline_metrics = compute_regression_metrics(y_qte_test, test_positive_baselines['qte_if_buy'])
price_model_metrics = compute_regression_metrics(y_price_test, pred_price)
price_baseline_metrics = compute_regression_metrics(y_price_test, test_positive_baselines['price_if_buy'])
expected_ca_model_metrics = compute_regression_metrics(test_df['vente_nette'], expected_ca_model_all)
expected_ca_baseline_metrics = compute_regression_metrics(test_df['vente_nette'], expected_ca_baseline_all)
expected_qte_model_metrics = compute_regression_metrics(test_df['qte_totale'], expected_qte_model_all)
expected_qte_baseline_metrics = compute_regression_metrics(test_df['qte_totale'], expected_qte_baseline_all)

# Constante de repli = moyenne d'entrainement de la cible : sert quand model ET baseline
# sont pires que la moyenne (R2 < 0). Un predicteur pire que "toujours la moyenne" ne
# doit jamais etre servi.
ca_constant = float(np.mean(y_ca_train)) if len(y_ca_train) else 0.0
qte_constant = float(np.mean(y_qte_train)) if len(y_qte_train) else 0.0
price_constant = float(np.mean(y_price_train)) if len(y_price_train) else 0.0

ca_strategy = choose_strategy(ca_model_metrics, ca_baseline_metrics, constant_value=ca_constant)
qte_strategy = choose_strategy(qte_model_metrics, qte_baseline_metrics, constant_value=qte_constant)
price_strategy = choose_strategy(price_model_metrics, price_baseline_metrics, constant_value=price_constant)

# Correction log -> esperance (voir nomadis_model_strategy.compute_mean_correction_factor),
# mesuree sur les jours d'achat du test. Le choix model/baseline/constante reste fait sur
# les predictions brutes ; le facteur n'est servi (api_ia) que si "model" est retenu.
for _strategy, _actual, _predicted in (
    (ca_strategy, y_ca_test, pred_ca),
    (qte_strategy, y_qte_test, pred_qte),
    (price_strategy, y_price_test, pred_price),
):
    _correction = compute_mean_correction_factor(_actual, _predicted)
    _strategy['mean_correction_factor'] = _correction['factor']
    _strategy['mean_correction'] = {**_correction, "measured_on": "exam_model_test_purchase_days"}
    _strategy['model_metrics_mean_corrected'] = compute_regression_metrics(
        _actual, np.asarray(_predicted, dtype=float) * _correction['factor']
    )
print(
    "[INFO] Correction log->moyenne (facteurs) : "
    f"CA {ca_strategy['mean_correction']} | QTE {qte_strategy['mean_correction']} | PRIX {price_strategy['mean_correction']}"
)


def _select_all(strategy, model_pred, baseline_pred, constant_value):
    if strategy['selected'] == 'model':
        return np.asarray(model_pred, dtype=float) * float(strategy.get('mean_correction_factor', 1.0))
    if strategy['selected'] == 'constant':
        return np.full(np.shape(model_pred), float(strategy.get('constant_value', constant_value)))
    return baseline_pred


selected_ca_if_buy_all = _select_all(ca_strategy, pred_ca_all, test_baselines['ca_if_buy'], ca_constant)
selected_qte_if_buy_all = _select_all(qte_strategy, pred_qte_all, test_baselines['qte_if_buy'], qte_constant)
selected_price_if_buy_all = _select_all(price_strategy, pred_price_all, test_baselines['price_if_buy'], price_constant)

expected_ca_selected_all = pred_achat * selected_ca_if_buy_all
expected_qte_selected_all = blend_expected_quantity(
    pred_achat,
    selected_ca_if_buy_all,
    selected_qte_if_buy_all,
    selected_price_if_buy_all,
    test_df['avg_price_hist'].to_numpy()
)

# Calibration MESUREE sur le test (ventes jamais vues) : un modele est considere calibre
# si le nombre d'acheteurs qu'il prevoit (somme des probas) est proche du nombre reel.
# `applied` est lu par api_ia (_purchase_calibration_applied) : True -> proba servie telle
# quelle ; False -> ancien blend prevu pour les modeles scale_pos_weight (ajoute des
# points d'habitude / recence a la proba). Il peut etre repris plus bas par le refit final.
expected_to_actual_buyers = float(pred_achat.sum() / max(1, int(y_achat_test.sum())))
exam_calibration_within_bounds = bool(0.8 <= expected_to_actual_buyers <= 1.25)
purchase_calibration = {
    "applied": exam_calibration_within_bounds,
    "decision_basis": "exam_model_test_split",
    "exam_within_bounds": exam_calibration_within_bounds,
    "method": "unweighted_logloss",
    "expected_to_actual_buyers_ratio": round(expected_to_actual_buyers, 4),
    "train_purchase_rate_pct": round(float(y_achat_train.mean() * 100.0), 4) if len(y_achat_train) else None,
    "test_purchase_rate_pct": round(float(y_achat_test.mean() * 100.0), 4) if len(y_achat_test) else None,
    "brier": round(float(brier_score_loss(y_achat_test, pred_achat)), 4) if len(np.unique(y_achat_test)) == 2 else None,
}
print(f"[INFO] Calibration probabilite d'achat (mesuree sur le test): {purchase_calibration}")

# References apprises : moyennes du modele d'examen sur des ventes qu'il n'a pas vues
# (remplacees plus bas par celles du modele final si le refit est retenu). Le serving
# (api_ia) et le plan V2 comparent chaque client a ces moyennes au lieu de seuils fixes
# (ex. "proba >= 20%") : un retrain sur d'autres donnees recale tous les seuils tout seul.
prediction_reference = {
    "purchase_probability_pct": round(float(np.mean(pred_achat) * 100.0), 6),
    "expected_ca": round(float(np.mean(expected_ca_selected_all)), 6),
    "actual_purchase_rate_pct": round(float(y_achat_test.mean() * 100.0), 6),
    "avg_ca_if_buy": round(float(np.mean(y_ca_train)), 6) if len(y_ca_train) else None,
    "computed_on": "test_split",
    "rows": int(len(test_df)),
}
print(f"[INFO] References de prediction: {prediction_reference}")

expected_ca_selected_metrics = compute_regression_metrics(test_df['vente_nette'], expected_ca_selected_all)
expected_qte_selected_metrics = compute_regression_metrics(test_df['qte_totale'], expected_qte_selected_all)

strategy_payload = {
    "strategy_version": 1,
    "generated_at": pd.Timestamp.utcnow().isoformat() + "Z",
    "selection_metric": ca_strategy["selection_metric"],
    "purchase": {
        "metrics": {
            **purchase_metrics,
            "brier": round(float(brier_score_loss(y_achat_test, pred_achat)), 4) if len(np.unique(y_achat_test)) == 2 else None,
        },
        "calibration": purchase_calibration,
    },
    "reference": prediction_reference,
    "targets": {
        "ca_if_buy": {
            **ca_strategy,
            "baseline_name": "historical_avg_ca_per_order_90d_fallback_vente_avg_3_then_vente_last",
            "model_metrics": ca_model_metrics,
            "baseline_metrics": ca_baseline_metrics,
            "serve_r2_floor": 0.0,
        },
        "qte_if_buy": {
            **qte_strategy,
            "baseline_name": "historical_avg_qte_per_order_90d_fallback_qte_avg_3_then_qte_last",
            "model_metrics": qte_model_metrics,
            "baseline_metrics": qte_baseline_metrics,
            "serve_r2_floor": 0.0,
        },
        "price_if_buy": {
            **price_strategy,
            "baseline_name": "historical_avg_price_hist_fallback_ca_over_qte",
            "model_metrics": price_model_metrics,
            "baseline_metrics": price_baseline_metrics,
            "serve_r2_floor": 0.0,
        },
    },
    "expected": {
        "ca_all_days": {
            "model_metrics": expected_ca_model_metrics,
            "baseline_metrics": expected_ca_baseline_metrics,
            "selected_metrics": expected_ca_selected_metrics,
        },
        "qte_all_days": {
            "model_metrics": expected_qte_model_metrics,
            "baseline_metrics": expected_qte_baseline_metrics,
            "selected_metrics": expected_qte_selected_metrics,
        },
    },
}

print(
    f"[INFO] ACHAT -> AUC: {purchase_metrics['auc'] if purchase_metrics['auc'] is not None else 'n/a'} "
    f"| Accuracy: {purchase_metrics['accuracy'] if purchase_metrics['accuracy'] is not None else 'n/a'}%"
)
print(
    f"[INFO] CA conditionnel modele -> R2: {ca_model_metrics['r2']} | "
    f"MAE: {ca_model_metrics['mae']} | MAPE: {ca_model_metrics['mape'] if ca_model_metrics['mape'] is not None else 'n/a'}%"
)
print(
    f"[INFO] CA conditionnel baseline -> R2: {ca_baseline_metrics['r2']} | "
    f"MAE: {ca_baseline_metrics['mae']} | MAPE: {ca_baseline_metrics['mape'] if ca_baseline_metrics['mape'] is not None else 'n/a'}% "
    f"| Serving: {ca_strategy['selected']}"
)
print(
    f"[INFO] QTE conditionnelle modele -> R2: {qte_model_metrics['r2']} | "
    f"MAE: {qte_model_metrics['mae']} | MAPE: {qte_model_metrics['mape'] if qte_model_metrics['mape'] is not None else 'n/a'}%"
)
print(
    f"[INFO] QTE conditionnelle baseline -> R2: {qte_baseline_metrics['r2']} | "
    f"MAE: {qte_baseline_metrics['mae']} | MAPE: {qte_baseline_metrics['mape'] if qte_baseline_metrics['mape'] is not None else 'n/a'}% "
    f"| Serving: {qte_strategy['selected']}"
)
print(
    f"[INFO] PRIX conditionnel modele -> R2: {price_model_metrics['r2']} | "
    f"MAE: {price_model_metrics['mae']} | MAPE: {price_model_metrics['mape'] if price_model_metrics['mape'] is not None else 'n/a'}%"
)
print(
    f"[INFO] PRIX conditionnel baseline -> R2: {price_baseline_metrics['r2']} | "
    f"MAE: {price_baseline_metrics['mae']} | MAPE: {price_baseline_metrics['mape'] if price_baseline_metrics['mape'] is not None else 'n/a'}% "
    f"| Serving: {price_strategy['selected']}"
)
print(
    f"[INFO] CA attendu tous jours -> modele R2: {expected_ca_model_metrics['r2']} | MAE: {expected_ca_model_metrics['mae']} "
    f"|| baseline R2: {expected_ca_baseline_metrics['r2']} | MAE: {expected_ca_baseline_metrics['mae']} "
    f"|| serving R2: {expected_ca_selected_metrics['r2']} | MAE: {expected_ca_selected_metrics['mae']}"
)
print(
    f"[INFO] QTE attendue tous jours -> modele R2: {expected_qte_model_metrics['r2']} | MAE: {expected_qte_model_metrics['mae']} "
    f"|| baseline R2: {expected_qte_baseline_metrics['r2']} | MAE: {expected_qte_baseline_metrics['mae']} "
    f"|| serving R2: {expected_qte_selected_metrics['r2']} | MAE: {expected_qte_selected_metrics['mae']}"
)

# Comparaison EQUITABLE candidat / production pour la porte de promotion : les deux
# modeles doivent avoir appris jusqu'a la MEME date et etre notes sur des jours qu'aucun
# des deux n'a vus.
#  - Production reentrainee sur 100% jusqu'a D (final_model.data_cutoff) : on entraine un
#    modele de comparaison jusqu'a D et on note les deux sur les jours APRES D.
#  - Production ancienne (date inconnue, apprise jusqu'a son split 80%) : examen 80/20
#    habituel, equitable pour elle.
production_strategy = load_strategy(ARGS.production_dir) if ARGS.production_dir else None
production_data_cutoff = resolve_production_data_cutoff(production_strategy)
candidate_promotion_metrics = {
    "purchase_probability": compute_promotion_classifier_metrics(y_achat_test, pred_achat),
    "ca_if_buy": compute_promotion_regression_metrics(y_ca_test, pred_ca),
    "quantity_if_buy": compute_promotion_regression_metrics(y_qte_test, pred_qte),
}
comparison_info = {
    "mode": "shared_holdout",
    "status": "ok",
    "production_data_cutoff": None,
    "window_start": pd.Timestamp(test_df['date'].min()).date().isoformat() if len(test_df) else None,
    "window_end": pd.Timestamp(test_df['date'].max()).date().isoformat() if len(test_df) else None,
}
production_promotion_metrics = None
if ARGS.production_dir and production_data_cutoff is None:
    production_promotion_metrics = evaluate_production_models(
        ARGS.production_dir,
        X_test,
        y_achat_test,
        test_positive_mask,
        y_ca_test,
        y_qte_test,
    )
elif ARGS.production_dir:
    window_mask = (df_model['date'] > production_data_cutoff).to_numpy()
    window_df = df_model[window_mask]
    window_purchases = int(window_df['achat_target'].sum())
    comparison_info = {
        "mode": "after_production_cutoff",
        "production_data_cutoff": production_data_cutoff.date().isoformat(),
        "window_start": pd.Timestamp(window_df['date'].min()).date().isoformat() if len(window_df) else None,
        "window_end": pd.Timestamp(window_df['date'].max()).date().isoformat() if len(window_df) else None,
        "window_purchases": window_purchases,
        "min_purchases": MIN_COMPARISON_PURCHASES,
    }
    if window_purchases < MIN_COMPARISON_PURCHASES:
        # Trop peu de ventes nouvelles depuis le modele en production : pas de preuve.
        comparison_info["status"] = "insufficient_data"
        candidate_promotion_metrics = None
    else:
        comparison_info["status"] = "ok"
        print(f"Modele de comparaison entraine jusqu'au {production_data_cutoff.date()} (meme horizon que la production)...")
        history_df = df_model[~window_mask]
        history_positive = history_df[history_df['achat_target'] == 1]
        X_history = history_df[saved_columns].loc[:, ~history_df[saved_columns].columns.duplicated()].copy()
        X_history_pos = history_positive[saved_columns].loc[:, ~history_positive[saved_columns].columns.duplicated()].copy()
        compare_achat = new_purchase_model()
        compare_achat.fit(X_history, history_df['achat_target'].astype(int), sample_weight=build_recency_weights(history_df['date']))
        compare_ca = new_regression_model()
        compare_ca.fit(X_history_pos, np.log1p(history_positive['vente_nette']), sample_weight=build_recency_weights(history_positive['date']))
        compare_qte = new_regression_model()
        compare_qte.fit(X_history_pos, np.log1p(history_positive['qte_totale']), sample_weight=build_recency_weights(history_positive['date']))

        X_window = window_df[saved_columns].loc[:, ~window_df[saved_columns].columns.duplicated()].copy()
        y_window = window_df['achat_target'].astype(int)
        window_positive_mask = y_window.to_numpy() == 1
        y_ca_window = window_df.loc[window_positive_mask, 'vente_nette']
        y_qte_window = window_df.loc[window_positive_mask, 'qte_totale']
        X_window_pos = X_window[window_positive_mask]
        candidate_promotion_metrics = {
            "purchase_probability": compute_promotion_classifier_metrics(y_window, compare_achat.predict_proba(X_window)[:, 1]),
            "ca_if_buy": compute_promotion_regression_metrics(
                y_ca_window, np.maximum(0.0, np.expm1(compare_ca.predict(X_window_pos)))
            ),
            "quantity_if_buy": compute_promotion_regression_metrics(
                y_qte_window, np.maximum(0.0, np.expm1(compare_qte.predict(X_window_pos)))
            ),
        }
        production_promotion_metrics = evaluate_production_models(
            ARGS.production_dir,
            X_window,
            y_window,
            window_positive_mask,
            y_ca_window,
            y_qte_window,
        )
print(f"[INFO] Comparaison promotion ({comparison_info}) -> production: {production_promotion_metrics} | candidat: {candidate_promotion_metrics}")

# ---------------------------------------------------------------------------
# Reentrainement FINAL sur 100% des donnees.
#
# Tout ce qui precede (notes, choix model/baseline/constante, calibration, comparaison
# avec la production pour la porte de promotion) vient du modele d'EXAMEN, entraine sur
# les 80% les plus anciens et note sur les 20% recents qu'il n'a jamais vus.
# Le modele mis en production est reentraine sur 100% avec les memes reglages : il
# apprend aussi la periode recente (changements de rythme, nouveaux clients). Il a vu
# toutes les donnees, on verifie donc seulement qu'il reste coherent avec le modele
# valide ; sinon on garde le modele d'examen (comportement historique).
# ---------------------------------------------------------------------------
validation_data_cutoff = pd.Timestamp(train_df['date'].max()).date().isoformat()
full_data_cutoff = pd.Timestamp(df_model['date'].max()).date().isoformat()
final_model_info = {
    "refit_on_full_data": False,
    "data_cutoff": validation_data_cutoff,
    "validation_data_cutoff": validation_data_cutoff,
    "reason": "disabled_by_argument" if ARGS.skip_final_refit else None,
}
if not ARGS.skip_final_refit:
    print(f"Reentrainement final sur 100% des donnees (jusqu'au {full_data_cutoff})...")
    X_all = df_model[saved_columns].loc[:, ~df_model[saved_columns].columns.duplicated()].copy()
    y_achat_all = df_model['achat_target'].astype(int)
    all_positive = df_model[df_model['achat_target'] == 1].copy()
    X_all_pos = all_positive[saved_columns].loc[:, ~all_positive[saved_columns].columns.duplicated()].copy()
    all_positive_weights = build_recency_weights(all_positive['date'])

    final_achat = new_purchase_model()
    final_achat.fit(X_all, y_achat_all, sample_weight=build_recency_weights(df_model['date']))
    final_ca = new_regression_model()
    final_ca.fit(X_all_pos, np.log1p(all_positive['vente_nette']), sample_weight=all_positive_weights)
    final_qte = new_regression_model()
    final_qte.fit(X_all_pos, np.log1p(all_positive['qte_totale']), sample_weight=all_positive_weights)
    final_price = new_regression_model()
    final_price.fit(X_all_pos, np.log1p(price_target(all_positive)), sample_weight=all_positive_weights)

    final_prob_recent = final_achat.predict_proba(X_test)[:, 1]
    final_ca_recent = np.maximum(0.0, np.expm1(final_ca.predict(X_test)))
    # Comparaison sur les lignes que LES DEUX modeles ont apprises (les 80% anciens) : sur
    # la periode recente, le modele final DOIT differer puisqu'il l'a apprise (mesure :
    # Spearman 0.81 sur le recent contre 0.975 sur l'ancien pour un refit sain).
    final_consistency = check_final_refit_consistency(
        validated_probabilities=model_achat.predict_proba(X_train)[:, 1],
        final_probabilities=final_achat.predict_proba(X_train)[:, 1],
        final_probabilities_all=final_achat.predict_proba(X_all)[:, 1],
        actual_purchases_all=y_achat_all,
        validated_ca_if_buy=np.maximum(0.0, np.expm1(model_ca.predict(X_train_pos))),
        final_ca_if_buy=np.maximum(0.0, np.expm1(final_ca.predict(X_train_pos))),
    )
    print(f"[INFO] Controles de coherence du modele final: {final_consistency}")

    if final_consistency['passed']:
        model_achat, model_ca, model_qte, model_price = final_achat, final_ca, final_qte, final_price
        # Le modele SERVI est le modele final : c'est sa calibration qui decide si sa proba
        # est servie telle quelle. Un ecart du modele d'examen vient surtout d'un changement
        # du taux d'achat entre le train et le test (periode que le refit a apprise) ; le
        # blend ancien n'est pas une correction valable d'une sous-estimation pour un modele
        # logloss. Le refit a passe ses controles (dont acheteurs prevus / reels).
        if not purchase_calibration["applied"]:
            purchase_calibration.update({
                "applied": True,
                "decision_basis": "final_refit_consistency",
                "final_buyers_ratio": final_consistency.get("checks", {}).get("buyers_ratio", {}).get("value"),
            })
        # References recalculees avec le modele qui sera SERVI, sur la periode recente :
        # periode incluse dans le refit (computed_on le dit), pas un test independant.
        final_selected_ca = _select_all(ca_strategy, final_ca_recent, test_baselines['ca_if_buy'], ca_constant)
        prediction_reference.update({
            "purchase_probability_pct": round(float(np.mean(final_prob_recent) * 100.0), 6),
            "expected_ca": round(float(np.mean(final_prob_recent * final_selected_ca)), 6),
            "avg_ca_if_buy": round(float(np.mean(all_positive['vente_nette'])), 6) if len(all_positive) else None,
            "computed_on": "recent_split_final_model",
        })
        final_model_info = {
            "refit_on_full_data": True,
            "data_cutoff": full_data_cutoff,
            "validation_data_cutoff": validation_data_cutoff,
            "rows": int(len(df_model)),
            "consistency": final_consistency,
        }
        print(f"[OK] Modele final entraine sur 100% des donnees (jusqu'au {full_data_cutoff}).")
    else:
        final_model_info.update({"reason": "consistency_checks_failed", "consistency": final_consistency})
        print(
            "[WARN] Modele final incoherent avec le modele valide "
            f"({final_consistency['failed_checks']}) : on garde le modele d'examen (80%)."
        )
strategy_payload["final_model"] = final_model_info

joblib.dump(model_achat, output_path('modele_nomadis_achat.pkl'))
joblib.dump(model_ca, output_path('modele_nomadis_ca.pkl'))
joblib.dump(model_qte, output_path('modele_nomadis_qte.pkl'))
joblib.dump(model_price, output_path('modele_nomadis_price.pkl'))

print("Preparation du modele XGBoost d'affectation commerciale...")
df_assignment_docs = pd.read_sql(text(get_assignment_dataset_query()), engine)
df_assignment_docs = drop_rows_after_cutoff(
    df_assignment_docs,
    'date_doc',
    data_cutoff_date,
    'dataset affectation commerciale'
)
df_assignment_docs['client_code'] = df_assignment_docs['client_code'].astype(str).str.strip()
df_assignment_docs['commercial_code'] = df_assignment_docs['commercial_code'].fillna('Inconnu').astype(str).str.strip()
df_assignment_docs = df_assignment_docs[df_assignment_docs['commercial_code'] != 'Inconnu'].copy()
df_assignment_docs = df_assignment_docs.rename(columns={'date_doc': 'date'})

df_assignment_train = df_ml.merge(
    df_assignment_docs[['client_code', 'date', 'commercial_code']],
    on=['client_code', 'date'],
    how='inner'
).copy()
df_assignment_train = df_assignment_train[df_assignment_train['commercial_code'].notna()].copy()
df_assignment_train['commercial_code'] = df_assignment_train['commercial_code'].astype(str).str.strip()
df_assignment_train = df_assignment_train[df_assignment_train['commercial_code'] != ''].copy()

if df_assignment_train['commercial_code'].nunique() >= 2:
    assignment_feature_frame = build_assignment_feature_frame(df_assignment_train)
    assignment_columns = list(assignment_feature_frame.columns)

    df_assignment_model = pd.concat([
        df_assignment_train[['date', 'commercial_code']].reset_index(drop=True),
        assignment_feature_frame.reset_index(drop=True)
    ], axis=1)
    df_assignment_model = df_assignment_model.loc[:, ~df_assignment_model.columns.duplicated()].copy()
    df_assignment_model = df_assignment_model.sort_values('date', kind='stable').reset_index(drop=True)

    train_assignment_mask = chronological_date_split_mask(df_assignment_model['date'], 0.8)
    train_assignment_df = df_assignment_model[train_assignment_mask].copy()
    test_assignment_df = df_assignment_model[~train_assignment_mask].copy()

    assignment_classes = sorted(train_assignment_df['commercial_code'].astype(str).str.strip().unique().tolist())
    if len(assignment_classes) < 2:
        print("[INFO] AFFECTATION -> ignoree, moins de deux commerciaux dans la fenetre d'entrainement.")
    else:
        assignment_label_to_id = {label: idx for idx, label in enumerate(assignment_classes)}
        unseen_test_mask = ~test_assignment_df['commercial_code'].astype(str).str.strip().isin(assignment_classes)
        unseen_test_rows = int(unseen_test_mask.sum())
        if unseen_test_rows:
            print(
                f"[WARN] AFFECTATION -> {unseen_test_rows} lignes de test ignorees "
                "car leur commercial n'existe pas encore dans le train."
            )
            test_assignment_df = test_assignment_df.loc[~unseen_test_mask].copy()

        joblib.dump(assignment_columns, output_path('colonnes_affectation.pkl'))
        joblib.dump(assignment_classes, output_path('classes_affectation.pkl'))

        X_assignment_train = train_assignment_df[assignment_columns].loc[:, ~train_assignment_df[assignment_columns].columns.duplicated()].copy()
        X_assignment_test = test_assignment_df[assignment_columns].loc[:, ~test_assignment_df[assignment_columns].columns.duplicated()].copy()
        y_assignment_train = train_assignment_df['commercial_code'].map(assignment_label_to_id).astype(int)
        y_assignment_test = test_assignment_df['commercial_code'].map(assignment_label_to_id).astype(int)
        assignment_train_weights = build_recency_weights(train_assignment_df['date'])

        model_affectation = XGBClassifier(
            n_estimators=260,
            learning_rate=0.05,
            max_depth=6,
            subsample=0.85,
            colsample_bytree=0.85,
            min_child_weight=2,
            objective='multi:softprob',
            eval_metric='mlogloss',
            num_class=len(assignment_classes),
            random_state=42,
            verbosity=0
        )
        model_affectation.fit(X_assignment_train, y_assignment_train, sample_weight=assignment_train_weights)
        joblib.dump(model_affectation, output_path('modele_nomadis_affectation.pkl'))

        if not test_assignment_df.empty:
            pred_assignment = model_affectation.predict(X_assignment_test)
            assignment_accuracy = accuracy_score(y_assignment_test, pred_assignment)
            print(f"[INFO] AFFECTATION -> Accuracy: {round(assignment_accuracy * 100, 1)}% | Classes train: {len(assignment_classes)}")
        else:
            print(f"[INFO] AFFECTATION -> modele entraine avec {len(assignment_classes)} classes train, sans jeu de test exploitable.")

        if not ARGS.skip_final_refit:
            # Final sur 100% : inclut aussi les commerciaux apparus dans la periode recente.
            final_assignment_classes = sorted(df_assignment_model['commercial_code'].astype(str).str.strip().unique().tolist())
            final_label_to_id = {label: idx for idx, label in enumerate(final_assignment_classes)}
            X_assignment_all = df_assignment_model[assignment_columns].loc[:, ~df_assignment_model[assignment_columns].columns.duplicated()].copy()
            y_assignment_all = df_assignment_model['commercial_code'].astype(str).str.strip().map(final_label_to_id).astype(int)
            final_affectation = XGBClassifier(
                n_estimators=260,
                learning_rate=0.05,
                max_depth=6,
                subsample=0.85,
                colsample_bytree=0.85,
                min_child_weight=2,
                objective='multi:softprob',
                eval_metric='mlogloss',
                num_class=len(final_assignment_classes),
                random_state=42,
                verbosity=0
            )
            final_affectation.fit(X_assignment_all, y_assignment_all, sample_weight=build_recency_weights(df_assignment_model['date']))
            joblib.dump(final_assignment_classes, output_path('classes_affectation.pkl'))
            joblib.dump(final_affectation, output_path('modele_nomadis_affectation.pkl'))
            print(f"[OK] AFFECTATION -> modele final sur 100% ({len(final_assignment_classes)} commerciaux).")
else:
    print("[INFO] AFFECTATION -> ignoree, moins de deux commerciaux exploitables.")

save_strategy(OUTPUT_DIR, strategy_payload)
purchase_auc = strategy_payload.get('purchase', {}).get('metrics', {}).get('auc')
precision_value = round(float(purchase_auc) * 100.0, 1) if purchase_auc is not None else 0.0
with open(output_path('precision.txt'), 'w', encoding='utf8') as f:
    f.write(str(precision_value))

print("Synchronisation du feature store canonique...")
# Best effort : le feature store de serving appartient a Flask (son scheduler le recalcule
# toutes les 5 min). Un echec ici (verrou tenu par un autre ecrivain, base occupee) ne doit
# pas faire perdre un entrainement deja termine et ses artefacts.
try:
    ensure_feature_store_tables(engine)
    serving_source_summary = build_feature_store_source_summary(
        engine,
        reference_now=serving_cutoff_date + pd.Timedelta(days=1)
    )
    # Meme calendrier que le refresh Flask (refresh_feature_store) : les lignes doivent
    # couvrir jusqu'a serving_horizon_end_date. Sans lui, le snapshot s'arretait au cutoff
    # alors que sa version (qui inclut l'horizon) annoncait la couverture : Flask le jugeait
    # a jour et ne le reconstruisait jamais -> "Pas d'historique exploitable" pour les dates
    # futures (ex. aujourd'hui).
    serving_bundle = build_canonical_feature_bundle(
        engine,
        cutoff_date=serving_cutoff_date,
        calendar_end_date=serving_source_summary.get('serving_horizon_end_date'),
    )
    persisted_feature_store = persist_feature_store_snapshot(
        engine,
        serving_bundle,
        serving_source_summary,
        reason='manual_full_retrain',
        # Flask (scheduler) est peut-etre deja en train d'ecrire ce store : ne pas attendre
        # (jusqu'a 30 min) pour ecrire la meme chose, l'entrainement continue sans.
        lock_timeout_seconds=5,
    )
    print(
        "[OK] feature store canonique synchronise "
        f"(version={persisted_feature_store['feature_state_version']}, "
        f"clients={persisted_feature_store['client_count']}, "
        f"cutoff={serving_source_summary.get('source_max_date') or serving_cutoff_date.date().isoformat()})."
    )
except Exception as feature_store_error:
    print(
        "[WARN] synchronisation du feature store ignoree (Flask la refera) : "
        f"{type(feature_store_error).__name__}: {str(feature_store_error).splitlines()[0][:300]}"
    )

print("Preparation de la base de prediction par client et jour...")
candidate_cols = list(dict.fromkeys([
    'client_code',
    *MAIN_CATEGORICAL_COLUMNS,
    *FEATURE_COLUMNS_BASE,
    'date'
]))
df_candidates = df_ml[candidate_cols].sort_values('date')
# Snapshot legacy pour audit/export. Le serving temps reel utilise
# desormais le feature store canonique ; ce CSV reste un artefact
# reproductible pour debug et entrainement manuel.
df_candidates = df_candidates.groupby(['client_code', 'jour_semaine'], as_index=False).tail(1)
df_candidates.to_csv(output_path('master_dataset_v3.csv'), index=False)

query_prefs = get_preferences_query(data_cutoff_date)
df_prefs = pd.read_sql(text(query_prefs), engine)
df_prefs['client_code'] = df_prefs['client_code'].astype(str).str.strip()
df_prefs['produit_nom'] = df_prefs['produit_nom'].fillna(df_prefs['produit_code']).astype(str).str.strip()
df_prefs['qte_moyenne'] = pd.to_numeric(df_prefs['qte_moyenne'], errors='coerce').fillna(1)
df_prefs.to_csv(output_path('preferences_clients_produits.csv'), index=False)

def mark_served_targets(metrics, strategy):
    """Indique, par cible CA/quantite, si le serving utilise vraiment le modele XGBoost
    (et non la baseline historique ou la constante). La politique de promotion ignore une
    cible que NI la production NI le candidat ne servent par le modele : la comparer
    reviendrait a juger un modele que personne n'utilise."""
    if metrics is None:
        return None
    marked = {name: dict(values) for name, values in metrics.items()}
    for promotion_target, strategy_target in (('ca_if_buy', 'ca_if_buy'), ('quantity_if_buy', 'qte_if_buy')):
        if promotion_target in marked:
            marked[promotion_target]['served_by_model'] = (
                resolve_effective_target_choice(strategy, strategy_target) == 'model'
            )
    return marked


if ARGS.result_json:
    production_promotion_metrics = mark_served_targets(production_promotion_metrics, production_strategy)
    candidate_promotion_metrics = mark_served_targets(candidate_promotion_metrics, strategy_payload)
    result_path = Path(ARGS.result_json)
    result_path.parent.mkdir(parents=True, exist_ok=True)
    result_path.write_text(json.dumps({
        "status": "success",
        "trained_at": pd.Timestamp.utcnow().isoformat(),
        "artifacts_dir": str(OUTPUT_DIR),
        "training_data_cutoff": final_model_info["data_cutoff"],
        "final_model": final_model_info,
        # Sur quelle periode et a horizon egal candidat et production ont ete compares.
        "comparison": comparison_info,
        # Periode sur laquelle la porte compare candidat et production.
        "holdout_window": {
            "start_date": comparison_info.get("window_start"),
            "end_date": comparison_info.get("window_end"),
        },
        "train_rows": int(len(train_df)),
        "test_rows": int(len(test_df)),
        "production_models_found": production_promotion_metrics is not None,
        # Schema des features avec lequel CE candidat a ete entraine (celui du code).
        "feature_schema_version": FEATURE_SCHEMA_VERSION,
        "current_model": production_promotion_metrics,
        "candidate_model": candidate_promotion_metrics,
        "purchase_calibration": purchase_calibration,
    }, ensure_ascii=False, indent=2), encoding='utf8')
    print(f"[OK] Rapport de promotion ecrit: {result_path}")

print("SUCCES ! Modeles IA re-entraines, evaluation chronologique explicite et strategie Dashboard persistee.")
