-- Cycle de vie d'une tournee de RECOUVREMENT validee (PLANNED -> IN_PROGRESS -> COMPLETED)
-- et resultat REEL de visite par client. Applique aussi au demarrage via
-- ensureRecoveryLifecycleTables() dans server.js.
--
-- "Valider" / "figer l'itineraire" n'est PAS un encaissement : aucune ligne `paiements`
-- n'est ecrite ici. Le statut de paiement ne change que sur un paiement reel ou un
-- resultat de visite explicitement enregistre.

CREATE TABLE IF NOT EXISTS recovery_tour_lifecycle (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tournee_code VARCHAR(191) NOT NULL,
  commercial_code VARCHAR(191) DEFAULT NULL,
  planned_date DATE DEFAULT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PLANNED',
  started_at DATETIME DEFAULT NULL,
  completed_at DATETIME DEFAULT NULL,
  completed_with_missing_outcomes TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_recovery_tour_lifecycle_code (tournee_code),
  KEY idx_recovery_tour_lifecycle_status (status),
  KEY idx_recovery_tour_lifecycle_business (commercial_code, planned_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS recovery_visit_outcome (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tournee_code VARCHAR(191) NOT NULL,
  client_code VARCHAR(191) NOT NULL,
  client_id VARCHAR(191) DEFAULT NULL,
  commercial_code VARCHAR(191) DEFAULT NULL,
  planned_date DATE DEFAULT NULL,
  outcome VARCHAR(40) NOT NULL DEFAULT 'OUTCOME_NOT_RECORDED',
  planned_collection_amount DECIMAL(15,3) DEFAULT NULL,
  frozen_total_balance DECIMAL(15,3) DEFAULT NULL,
  frozen_due_amount DECIMAL(15,3) DEFAULT NULL,
  payment_cadence_days DECIMAL(15,3) DEFAULT NULL,
  amount_paid DECIMAL(15,3) DEFAULT NULL,
  remaining_balance DECIMAL(15,3) DEFAULT NULL,
  promised_date DATE DEFAULT NULL,
  next_follow_up_date DATE DEFAULT NULL,
  active_in_recovery TINYINT(1) NOT NULL DEFAULT 1,
  return_reason VARCHAR(60) DEFAULT NULL,
  removed_from_tour TINYINT(1) NOT NULL DEFAULT 0,
  note TEXT DEFAULT NULL,
  visit_date_actual DATETIME DEFAULT NULL,
  recorded_by_commercial VARCHAR(191) DEFAULT NULL,
  reconciled_at DATETIME DEFAULT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_recovery_visit_outcome_tour_client (tournee_code, client_code),
  KEY idx_recovery_visit_outcome_client (client_code, planned_date),
  KEY idx_recovery_visit_outcome_reconcile (client_code, reconciled_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS recovery_visit_outcome_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  tournee_code VARCHAR(191) NOT NULL,
  client_code VARCHAR(191) NOT NULL,
  outcome VARCHAR(40) NOT NULL,
  amount_paid DECIMAL(15,3) DEFAULT NULL,
  remaining_balance DECIMAL(15,3) DEFAULT NULL,
  recorded_by_commercial VARCHAR(191) DEFAULT NULL,
  snapshot_json LONGTEXT DEFAULT NULL,
  recorded_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_recovery_visit_outcome_log_tour_client (tournee_code, client_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
