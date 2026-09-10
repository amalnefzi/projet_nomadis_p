-- =============================================================================
-- Index de performance pour la generation du plan de recouvrement (Groupe A).
--
-- Objectif : les requetes de `loadRecoveryProfiles` et de l'historique client
-- scannent aujourd'hui `entetecommercials` / `paiements` / `lignecommercials`
-- integralement parce que les colonnes indexables sont enveloppees dans des
-- fonctions (`TRIM(client_code)`, `DATE(date)`, `LOWER(TRIM(type))`).
--
-- Ces index ne changent AUCUN resultat : le SQL applicatif reste identique, seul
-- le chemin d'acces change.
--
-- !!! A APPLIQUER DANS UNE FENETRE DE MAINTENANCE : `ALTER TABLE ... ADD INDEX`
--     sur ces grosses tables prend un verrou et du temps. Ne PAS lancer en pleine
--     journee. Le serveur applicatif ne cree pas ces index automatiquement.
--
-- Verifier d'abord la version : SELECT VERSION();
--   - MySQL >= 8.0.13            -> section A (index fonctionnels, aucun changement de requete)
--   - MySQL 5.7.x / MariaDB 10.2+ -> section B (colonnes generees + adapter les requetes)
-- =============================================================================


-- -----------------------------------------------------------------------------
-- SECTION A — MySQL >= 8.0.13 : index d'expression (recommande)
-- Les requetes existantes les utilisent telles quelles, rien d'autre a changer.
-- -----------------------------------------------------------------------------

-- entetecommercials : filtre recouvrement = type + client_code + date
CREATE INDEX idx_ec_reco_type_client_date
  ON entetecommercials (
    (LOWER(TRIM(COALESCE(type, '')))),
    (TRIM(client_code)),
    (CAST(date AS DATE))
  );

-- entetecommercials : historique client (type IN ('facture','bl','blf') brut + client_code)
CREATE INDEX idx_ec_hist_client_date
  ON entetecommercials (
    (TRIM(client_code)),
    type,
    (CAST(date AS DATE))
  );

-- paiements : filtre recouvrement = client_code + date (+ paiement valide)
CREATE INDEX idx_paiements_client_date
  ON paiements (
    (TRIM(client_code)),
    (CAST(date AS DATE))
  );

-- lignecommercials : jointure quantite par document (souvent deja indexe)
CREATE INDEX idx_lc_entetecommercial_code
  ON lignecommercials (entetecommercial_code);

-- client_visits : historique commercial / derniere visite
CREATE INDEX idx_cv_status_checkin
  ON client_visits (validation_status, check_in_at);

CREATE INDEX idx_cv_client_checkin
  ON client_visits ((TRIM(client_code)), check_in_at);

-- recovery_visit_outcome : couche d'ajustement (deja partiellement indexee ; utile si
-- la reconciliation batch grossit)
CREATE INDEX idx_rvo_active_client
  ON recovery_visit_outcome (removed_from_tour, client_code, reconciled_at);


-- -----------------------------------------------------------------------------
-- SECTION B — MySQL 5.7 / MariaDB : colonnes generees STORED + index
-- ATTENTION : necessite EN PLUS d'adapter les requetes applicatives pour
-- referencer ces colonnes (client_code_trimmed, type_norm, doc_date) au lieu des
-- expressions. Me demander de faire l'adaptation code si vous etes dans ce cas.
-- -----------------------------------------------------------------------------

-- ALTER TABLE entetecommercials
--   ADD COLUMN client_code_trimmed VARCHAR(191)
--     GENERATED ALWAYS AS (TRIM(client_code)) STORED,
--   ADD COLUMN type_norm VARCHAR(64)
--     GENERATED ALWAYS AS (LOWER(TRIM(COALESCE(type, '')))) STORED,
--   ADD COLUMN doc_date DATE
--     GENERATED ALWAYS AS (CAST(date AS DATE)) STORED,
--   ADD INDEX idx_ec_reco (type_norm, client_code_trimmed, doc_date),
--   ADD INDEX idx_ec_hist (client_code_trimmed, type, doc_date);
--
-- ALTER TABLE paiements
--   ADD COLUMN client_code_trimmed VARCHAR(191)
--     GENERATED ALWAYS AS (TRIM(client_code)) STORED,
--   ADD COLUMN pay_date DATE
--     GENERATED ALWAYS AS (CAST(date AS DATE)) STORED,
--   ADD INDEX idx_paiements_client_date (client_code_trimmed, pay_date);
--
-- ALTER TABLE lignecommercials ADD INDEX idx_lc_entete (entetecommercial_code);
-- ALTER TABLE client_visits ADD INDEX idx_cv_status_checkin (validation_status, check_in_at);


-- -----------------------------------------------------------------------------
-- VERIFICATION (avant / apres) : le plan doit passer de "ALL" (full scan) a
-- "range" / "ref" sur les nouveaux index.
-- -----------------------------------------------------------------------------
-- EXPLAIN
-- SELECT e.client_code, e.code, LOWER(TRIM(COALESCE(e.type,''))) AS t, DATE(e.date) AS d
-- FROM entetecommercials e
-- WHERE e.deleted_at IS NULL
--   AND LOWER(TRIM(COALESCE(e.type,''))) IN ('bl','blf','avoir')
--   AND (e.annule IS NULL OR TRIM(e.annule) = '' OR TRIM(e.annule) = '0')
--   AND DATE(e.date) <= CURDATE()
--   AND TRIM(e.client_code) IN ('00123','00456');
--
-- EXPLAIN
-- SELECT p.id FROM paiements p
-- WHERE p.deleted_at IS NULL AND p.date IS NOT NULL
--   AND CAST(COALESCE(p.montant,'0') AS DECIMAL(15,3)) > 0
--   AND (p.codeAnnulation IS NULL OR TRIM(p.codeAnnulation) = '')
--   AND DATE(p.date) <= CURDATE()
--   AND TRIM(p.client_code) IN ('00123','00456');
