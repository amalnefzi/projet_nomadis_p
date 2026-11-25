import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy.stats import spearmanr
from sklearn.metrics import (
    accuracy_score,
    log_loss,
    mean_absolute_error,
    mean_absolute_percentage_error,
    r2_score,
    roc_auc_score,
)


MODEL_STRATEGY_FILENAME = "model_strategy.json"
STRATEGY_VERSION = 1
SELECTION_METRIC = "mae"


def chronological_date_split_mask(dates, train_ratio=0.8):
    """Masque train d'un decoupage chronologique qui ne coupe JAMAIS une journee.

    Un decoupage a la ligne (iloc[:80%]) placait une partie des clients d'un meme jour
    dans le train et le reste dans le test (fuite), et le partage changeait d'un run a
    l'autre. Ici la frontiere est la date de la ligne a ~80% : tout ce qui est
    strictement avant va au train, cette date et la suite au test. Si la premiere date
    porte a elle seule plus de 80% des lignes, elle va au train.
    """
    normalized = pd.to_datetime(pd.Series(list(dates))).dt.normalize()
    if normalized.empty:
        return np.zeros(0, dtype=bool)
    ordered = normalized.sort_values(kind="stable").reset_index(drop=True)
    split_index = min(max(1, int(len(ordered) * train_ratio)), len(ordered) - 1)
    boundary = ordered.iloc[split_index]
    mask = (normalized < boundary).to_numpy()
    if not mask.any():
        mask = (normalized <= boundary).to_numpy()
    return mask


def _as_float_array(values):
    return np.asarray(values, dtype=float)


def _safe_round(value, digits=4):
    if value is None:
        return None
    if not np.isfinite(value):
        return None
    return round(float(value), digits)


def compute_regression_metrics(y_true, y_pred):
    y_true = _as_float_array(y_true)
    y_pred = _as_float_array(y_pred)
    finite_mask = np.isfinite(y_true) & np.isfinite(y_pred)
    if not finite_mask.any():
        return {"r2": None, "mae": None, "mape": None}

    y_true = y_true[finite_mask]
    y_pred = y_pred[finite_mask]

    mae = mean_absolute_error(y_true, y_pred)

    if len(y_true) >= 2 and np.unique(y_true).size >= 2:
        r2 = r2_score(y_true, y_pred)
    else:
        r2 = None

    positive_mask = np.abs(y_true) > 1e-9
    if positive_mask.any():
        mape = mean_absolute_percentage_error(y_true[positive_mask], y_pred[positive_mask]) * 100.0
    else:
        mape = None

    return {
        "r2": _safe_round(r2, 4),
        "mae": _safe_round(mae, 4),
        "mape": _safe_round(mape, 1),
    }


def compute_classifier_metrics(y_true, y_prob):
    y_true = np.asarray(y_true, dtype=int)
    y_prob = np.clip(_as_float_array(y_prob), 0.0, 1.0)
    if len(np.unique(y_true)) < 2:
        return {"auc": None, "accuracy": None}

    auc = roc_auc_score(y_true, y_prob)
    accuracy = accuracy_score(y_true, (y_prob >= 0.5).astype(int))
    return {
        "auc": _safe_round(auc, 4),
        "accuracy": _safe_round(accuracy * 100.0, 1),
    }


# Metriques au format attendu par la politique de promotion Node
# (sales_learning_candidate_service.js : evaluatePromotionTarget). Meme format que
# train_candidate_feedback.py pour que les deux familles de candidats soient comparables.
def compute_promotion_classifier_metrics(y_true, y_prob):
    actual = np.asarray(y_true, dtype=int)
    probabilities = np.clip(_as_float_array(y_prob), 1e-6, 1 - 1e-6)
    if actual.size == 0:
        return {
            "comparable_count": 0,
            "positive_count": 0,
            "negative_count": 0,
            "auc": None,
            "logloss": None,
            "bias": None,
        }

    positive_count = int(actual.sum())
    auc = None
    if len(np.unique(actual)) >= 2:
        auc = round(float(roc_auc_score(actual, probabilities)), 6)
    return {
        "comparable_count": int(actual.size),
        "positive_count": positive_count,
        "negative_count": int(actual.size - positive_count),
        "auc": auc,
        "logloss": round(float(log_loss(actual, probabilities, labels=[0, 1])), 6),
        "bias": round(float(np.mean(probabilities - actual)), 6),
    }


def compute_promotion_regression_metrics(y_true, y_pred):
    actual = _as_float_array(y_true)
    predicted = _as_float_array(y_pred)
    if actual.size == 0:
        return {
            "comparable_count": 0,
            "mae": None,
            "rmse": None,
            "bias": None,
            "mape_valid_count": 0,
            "mape": None,
        }

    errors = predicted - actual
    valid_mape_mask = actual > 0
    return {
        "comparable_count": int(actual.size),
        "mae": round(float(np.mean(np.abs(errors))), 6),
        "rmse": round(float(np.sqrt(np.mean(np.square(errors)))), 6),
        "bias": round(float(np.mean(errors)), 6),
        "mape_valid_count": int(valid_mape_mask.sum()),
        "mape": round(float(np.mean(np.abs(errors[valid_mape_mask] / actual[valid_mape_mask])) * 100), 6)
        if valid_mape_mask.any()
        else None,
    }


def _first_positive_feature(frame, columns, default=0.0):
    result = np.full(len(frame), float(default), dtype=float)
    locked = np.zeros(len(frame), dtype=bool)
    for column in columns:
        if column not in frame.columns:
            continue
        values = pd_to_numeric(frame[column])
        eligible = (~locked) & np.isfinite(values) & (values > 0)
        result[eligible] = values[eligible]
        locked[eligible] = True
    return result


def pd_to_numeric(values):
    return np.asarray(values, dtype=float)


def build_historical_baselines(frame):
    baseline_ca = _first_positive_feature(
        frame,
        ["avg_ca_per_order_90d", "vente_avg_3", "vente_last"],
        default=0.0,
    )
    baseline_qte = _first_positive_feature(
        frame,
        ["avg_qte_per_order_90d", "qte_avg_3", "qte_last"],
        default=0.0,
    )

    baseline_price = _first_positive_feature(frame, ["avg_price_hist"], default=0.0)
    missing_price = ~(np.isfinite(baseline_price) & (baseline_price > 0))
    ratio_mask = missing_price & (baseline_qte > 0)
    baseline_price[ratio_mask] = baseline_ca[ratio_mask] / baseline_qte[ratio_mask]
    baseline_price[~np.isfinite(baseline_price)] = 0.0

    return {
        "ca_if_buy": np.maximum(0.0, baseline_ca),
        "qte_if_buy": np.maximum(0.0, baseline_qte),
        "price_if_buy": np.maximum(0.0, baseline_price),
    }


def choose_strategy(
    model_metrics,
    baseline_metrics,
    metric_name=SELECTION_METRIC,
    constant_value=None,
    r2_floor=0.0,
):
    """Choisit model / baseline_history, avec un garde-fou : si l'option retenue a un
    R2 < r2_floor (donc PIRE qu'un simple constant = moyenne d'entrainement), on retombe
    sur "constant" quand `constant_value` est fourni. Un modele plus mauvais que la
    moyenne ne doit jamais etre servi."""
    model_value = model_metrics.get(metric_name)
    baseline_value = baseline_metrics.get(metric_name)

    def _with_constant_guard(choice):
        if constant_value is None:
            return choice
        metrics_for_choice = model_metrics if choice["selected"] == "model" else baseline_metrics
        r2 = metrics_for_choice.get("r2")
        if r2 is not None and np.isfinite(float(r2)) and float(r2) < r2_floor:
            return {
                "selected": "constant",
                "selection_metric": metric_name,
                "reason": "model_and_baseline_worse_than_mean",
                "constant_value": round(float(constant_value), 6),
                "rejected_choice": choice["selected"],
                "rejected_r2": _safe_round(float(r2), 4),
            }
        return choice

    if model_value is None and baseline_value is None:
        return {
            "selected": "model",
            "selection_metric": metric_name,
            "reason": "baseline_and_model_unavailable",
        }
    if model_value is None:
        return _with_constant_guard({
            "selected": "baseline_history",
            "selection_metric": metric_name,
            "reason": "model_metric_unavailable",
        })
    if baseline_value is None:
        return _with_constant_guard({
            "selected": "model",
            "selection_metric": metric_name,
            "reason": "baseline_metric_unavailable",
        })
    if model_value <= baseline_value:
        return _with_constant_guard({
            "selected": "model",
            "selection_metric": metric_name,
            "reason": "model_beats_or_matches_baseline",
        })
    return _with_constant_guard({
        "selected": "baseline_history",
        "selection_metric": metric_name,
        "reason": "baseline_beats_model",
    })


def default_strategy():
    return {
        "strategy_version": STRATEGY_VERSION,
        "selection_metric": SELECTION_METRIC,
        "targets": {
            "ca_if_buy": {"selected": "model"},
            "qte_if_buy": {"selected": "model"},
            "price_if_buy": {"selected": "model"},
        },
    }


def resolve_target_choice(strategy, target_name):
    targets = strategy.get("targets") if isinstance(strategy, dict) else {}
    target_entry = targets.get(target_name) if isinstance(targets, dict) else {}
    selected = target_entry.get("selected") if isinstance(target_entry, dict) else None
    return selected if selected in {"model", "baseline_history", "constant"} else "model"


def _extract_target_model_r2(target_entry):
    if not isinstance(target_entry, dict):
        return None
    model_metrics = target_entry.get("model_metrics")
    if not isinstance(model_metrics, dict):
        return None
    r2 = model_metrics.get("r2")
    try:
        r2 = float(r2)
    except (TypeError, ValueError):
        return None
    return r2 if np.isfinite(r2) else None


def resolve_effective_target_choice(strategy, target_name, serve_r2_floor=None):
    """Comme resolve_target_choice, mais avec un garde-fou applique AU MOMENT DU SERVICE :
    si la strategie dit "model" alors que le R2 hors-echantillon du modele est < seuil
    (par defaut 0.0 => pire qu'une simple moyenne), on retombe sur "constant". Cela
    protege meme quand model_strategy.json est perime (genere avant l'ajout du garde-fou
    a l'entrainement). Ne change jamais un choix "baseline_history" ou "constant" deja pose."""
    choice = resolve_target_choice(strategy, target_name)
    if choice != "model":
        return choice

    targets = strategy.get("targets") if isinstance(strategy, dict) else {}
    target_entry = targets.get(target_name) if isinstance(targets, dict) else {}

    floor = serve_r2_floor
    if floor is None and isinstance(target_entry, dict):
        try:
            floor = float(target_entry.get("serve_r2_floor"))
        except (TypeError, ValueError):
            floor = None
    if floor is None:
        floor = 0.0

    model_r2 = _extract_target_model_r2(target_entry)
    if model_r2 is not None and model_r2 < float(floor):
        return "constant"
    return "model"


def resolve_target_constant(strategy, target_name, default=0.0):
    targets = strategy.get("targets") if isinstance(strategy, dict) else {}
    target_entry = targets.get(target_name) if isinstance(targets, dict) else {}
    if not isinstance(target_entry, dict):
        return default
    value = target_entry.get("constant_value")
    try:
        value = float(value)
    except (TypeError, ValueError):
        return default
    return value if np.isfinite(value) else default


# Les regressions CA / QTE / prix apprennent log1p(cible) : expm1(prediction) redonne
# une valeur proche de la MEDIANE, pas de la moyenne (mesure : CA si achat servi 64 DT
# pour 80 DT reels en moyenne). Or l'aval somme ces valeurs (CA attendu = proba x CA,
# budget, chargement) : il faut l'esperance. Facteur multiplicatif mesure HORS
# echantillon (modele d'examen, jours d'achat du test) = somme reelle / somme predite.
MEAN_CORRECTION_BOUNDS = (0.67, 1.6)
MEAN_CORRECTION_MIN_ROWS = 50


def compute_mean_correction_factor(y_true, y_pred, bounds=MEAN_CORRECTION_BOUNDS, min_rows=MEAN_CORRECTION_MIN_ROWS):
    actual = _as_float_array(y_true)
    predicted = _as_float_array(y_pred)
    valid = np.isfinite(actual) & np.isfinite(predicted)
    actual, predicted = actual[valid], predicted[valid]
    if actual.size < min_rows or predicted.sum() <= 0:
        return {"factor": 1.0, "raw_ratio": None, "rows": int(actual.size), "status": "insufficient_data"}
    raw_ratio = float(actual.sum() / predicted.sum())
    factor = float(np.clip(raw_ratio, bounds[0], bounds[1]))
    return {
        "factor": round(factor, 4),
        "raw_ratio": round(raw_ratio, 4),
        "rows": int(actual.size),
        "status": "ok" if factor == raw_ratio else "clipped",
    }


def resolve_target_mean_correction(strategy, target_name):
    """Facteur a appliquer aux predictions MODELE de la cible (1.0 si absent/invalide)."""
    targets = strategy.get("targets") if isinstance(strategy, dict) else {}
    target_entry = targets.get(target_name) if isinstance(targets, dict) else {}
    if not isinstance(target_entry, dict):
        return 1.0
    try:
        value = float(target_entry.get("mean_correction_factor"))
    except (TypeError, ValueError):
        return 1.0
    if not np.isfinite(value) or value <= 0:
        return 1.0
    return float(np.clip(value, MEAN_CORRECTION_BOUNDS[0], MEAN_CORRECTION_BOUNDS[1]))


def save_strategy(base_dir, strategy_payload):
    strategy_path = Path(base_dir) / MODEL_STRATEGY_FILENAME
    strategy_path.write_text(
        json.dumps(strategy_payload, ensure_ascii=True, indent=2),
        encoding="utf8",
    )
    return strategy_path


def load_strategy(base_dir):
    strategy_path = Path(base_dir) / MODEL_STRATEGY_FILENAME
    if not strategy_path.exists():
        return default_strategy()

    try:
        payload = json.loads(strategy_path.read_text(encoding="utf8"))
    except Exception:
        return default_strategy()

    strategy = default_strategy()
    if isinstance(payload, dict):
        strategy.update({
            "strategy_version": payload.get("strategy_version", strategy["strategy_version"]),
            "selection_metric": payload.get("selection_metric", strategy["selection_metric"]),
        })
        # Le bloc purchase porte le flag de calibration lu par api_ia
        # (_purchase_calibration_applied) : il ne doit pas etre perdu au chargement.
        if isinstance(payload.get("purchase"), dict):
            strategy["purchase"] = payload["purchase"]
        if isinstance(payload.get("reference"), dict):
            strategy["reference"] = payload["reference"]
        if isinstance(payload.get("final_model"), dict):
            strategy["final_model"] = payload["final_model"]
        payload_targets = payload.get("targets")
        if isinstance(payload_targets, dict):
            for target_name in strategy["targets"]:
                target_payload = payload_targets.get(target_name)
                if isinstance(target_payload, dict):
                    strategy["targets"][target_name] = {
                        **strategy["targets"][target_name],
                        **target_payload,
                    }
    return strategy


def extract_precision_score(strategy):
    if not isinstance(strategy, dict):
        return None
    purchase = strategy.get("purchase")
    if not isinstance(purchase, dict):
        return None
    metrics = purchase.get("metrics")
    if not isinstance(metrics, dict):
        return None
    auc = metrics.get("auc")
    if auc is None or not np.isfinite(float(auc)):
        return None
    return round(float(auc) * 100.0, 1)


# ---------------------------------------------------------------------------
# Reentrainement final sur 100% des donnees.
#
# train_auto evalue d'abord un modele entraine sur les 80% les plus anciens (examen sur
# les 20% recents, jamais vus). Le modele mis en production est ensuite reentraine sur
# 100% pour apprendre aussi la periode recente (changements de rythme, nouveaux clients).
# Ce modele final a vu toutes les donnees : on ne peut plus l'examiner honnetement, on
# verifie seulement qu'il reste coherent avec le modele valide. Sinon on garde ce dernier.
# ---------------------------------------------------------------------------
FINAL_REFIT_TOLERANCES = {
    "buyers_ratio": (0.8, 1.25),
    "rank_correlation_min": 0.9,
    "mean_probability_ratio": (0.8, 1.25),
    "ca_median_ratio": (0.67, 1.5),
}


def check_final_refit_consistency(
    validated_probabilities,
    final_probabilities,
    final_probabilities_all,
    actual_purchases_all,
    validated_ca_if_buy,
    final_ca_if_buy,
    tolerances=None,
):
    """Controles de coherence du modele final (100%) face au modele valide (80%).

    - validated_/final_probabilities : probas des deux modeles sur les MEMES lignes, que les
      deux ont apprises (80% anciens). Sur la periode recente le modele final differe
      forcement : il l'a apprise, c'est le but.
    - final_probabilities_all / actual_purchases_all : toutes les lignes (acheteurs prevus
      vs reels : le modele final doit rester calibre)
    - validated_/final_ca_if_buy : CA si achat predit par les deux modeles, memes lignes (80%)
    """
    limits = {**FINAL_REFIT_TOLERANCES, **(tolerances or {})}
    validated = _as_float_array(validated_probabilities)
    final = _as_float_array(final_probabilities)
    final_all = _as_float_array(final_probabilities_all)
    actual_all = _as_float_array(actual_purchases_all)
    validated_ca = _as_float_array(validated_ca_if_buy)
    final_ca = _as_float_array(final_ca_if_buy)

    def _ratio(numerator, denominator):
        return float(numerator / denominator) if denominator and np.isfinite(denominator) and denominator > 0 else None

    buyers_ratio = _ratio(final_all.sum(), actual_all.sum())
    if validated.size >= 2 and np.std(validated) > 0 and np.std(final) > 0:
        rank_correlation = float(spearmanr(validated, final).statistic)
    else:
        rank_correlation = None
    mean_probability_ratio = _ratio(final.mean() if final.size else 0.0, validated.mean() if validated.size else 0.0)
    ca_median_ratio = _ratio(
        np.median(final_ca) if final_ca.size else 0.0,
        np.median(validated_ca) if validated_ca.size else 0.0,
    )

    def _within(value, bounds):
        return value is not None and bounds[0] <= value <= bounds[1]

    checks = {
        "buyers_ratio": {
            "value": _safe_round(buyers_ratio, 4) if buyers_ratio is not None else None,
            "bounds": list(limits["buyers_ratio"]),
            "ok": _within(buyers_ratio, limits["buyers_ratio"]),
        },
        "rank_correlation": {
            "value": _safe_round(rank_correlation, 4) if rank_correlation is not None else None,
            "min": limits["rank_correlation_min"],
            "ok": rank_correlation is not None and rank_correlation >= limits["rank_correlation_min"],
        },
        "mean_probability_ratio": {
            "value": _safe_round(mean_probability_ratio, 4) if mean_probability_ratio is not None else None,
            "bounds": list(limits["mean_probability_ratio"]),
            "ok": _within(mean_probability_ratio, limits["mean_probability_ratio"]),
        },
        "ca_median_ratio": {
            "value": _safe_round(ca_median_ratio, 4) if ca_median_ratio is not None else None,
            "bounds": list(limits["ca_median_ratio"]),
            "ok": _within(ca_median_ratio, limits["ca_median_ratio"]),
        },
    }
    failed = [name for name, check in checks.items() if not check["ok"]]
    return {"passed": not failed, "failed_checks": failed, "checks": checks}


# ---------------------------------------------------------------------------
# Comparaison EQUITABLE candidat / production pour la porte de promotion.
#
# Un modele de production reentraine sur 100% a vu toutes les ventes jusqu'a sa date D.
# Le noter sur une periode anterieure a D reviendrait a lui faire passer un examen dont
# il connait les reponses : il gagnerait toujours. On compare donc un candidat entraine
# lui aussi jusqu'a D, et les deux sont notes sur les jours APRES D (inconnus des deux).
# ---------------------------------------------------------------------------
MIN_COMPARISON_PURCHASES = 50


def resolve_production_data_cutoff(strategy):
    """Date jusqu'a laquelle le modele de production a appris, ou None si inconnue
    (modele anterieur au reentrainement final : il n'a appris que jusqu'a son split 80%,
    l'examen 80/20 habituel reste alors equitable)."""
    final_model = strategy.get("final_model") if isinstance(strategy, dict) else None
    if not isinstance(final_model, dict) or not final_model.get("data_cutoff"):
        return None
    try:
        import pandas as pd
        cutoff = pd.Timestamp(final_model["data_cutoff"]).normalize()
    except (TypeError, ValueError):
        return None
    return cutoff


# ---------------------------------------------------------------------------
# Seuils RELATIFS : chaque client est compare aux moyennes apprises par le modele
# (bloc "reference" de model_strategy.json, ecrit par train_auto) au lieu de seuils
# fixes calibres a la main. Memes constantes et meme formule que prediction_reference.js
# (Node) : dashboard et plan V2 classent de la meme facon.
# ---------------------------------------------------------------------------

# Au-dela de LIFT_SIGNAL_MAX fois la moyenne, le signal est plein (1.0).
LIFT_SIGNAL_MAX = 10.0
# "Au-dessus de la moyenne" : equivalent relatif de l'ancien filtre "proba >= 20%".
LIFT_LIKELY = 1.0
# Equivalent relatif de l'ancien filtre "CA attendu >= 12 DT".
EXPECTED_CA_LIFT_LIKELY = 0.5


def resolve_prediction_reference(strategy):
    """Bloc reference valide, ou None (ancien modele : le serving garde ses seuils fixes)."""
    reference = strategy.get("reference") if isinstance(strategy, dict) else None
    if not isinstance(reference, dict):
        return None
    try:
        purchase_pct = float(reference.get("purchase_probability_pct"))
        expected_ca = float(reference.get("expected_ca"))
    except (TypeError, ValueError):
        return None
    if not (np.isfinite(purchase_pct) and purchase_pct > 0 and np.isfinite(expected_ca) and expected_ca > 0):
        return None
    return {"purchase_probability_pct": purchase_pct, "expected_ca": expected_ca}


def lift_signal(value, reference_value):
    """0..1 : 0 si nul, ~0.29 a la moyenne, ~0.58 a 3x la moyenne, 1.0 a 10x et au-dela.
    Echelle logarithmique pour garder un classement entre les tres bons clients."""
    try:
        value = float(value)
        reference_value = float(reference_value)
    except (TypeError, ValueError):
        return 0.0
    if not (np.isfinite(value) and np.isfinite(reference_value)) or reference_value <= 0 or value <= 0:
        return 0.0
    return float(min(1.0, np.log1p(value / reference_value) / np.log1p(LIFT_SIGNAL_MAX)))
