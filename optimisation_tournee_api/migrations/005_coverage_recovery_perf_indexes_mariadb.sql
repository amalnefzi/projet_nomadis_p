-- =============================================================================
-- Index de performance pour la generation du plan de recouvrement -- variante
-- MariaDB (section B de la migration 004).
--
-- Contexte : la migration 004 propose des index fonctionnels MySQL >= 8.0.13
-- (section A). Verifie sur cet environnement (`SELECT VERSION()`), le serveur
-- est MariaDB 10.4.x, qui ne supporte pas la syntaxe `CREATE INDEX idx ON t
-- ((expression))`. Cette migration applique donc la section B documentee dans
-- 004 : colonnes generees STORED (qui materialisent TRIM()/DATE()/LOWER())
-- + index dessus. Les requetes applicatives ont ete adaptees en meme temps
-- (coverage_recovery_profiles.js) pour lire ces colonnes au lieu des
-- expressions -- sans quoi l'optimiseur continue de faire un scan complet.
--
-- Aucun resultat ne change : les colonnes generees recalculent exactement les
-- memes expressions que le SQL applicatif remplace.
--
-- Table de taille reduite sur cet environnement de dev (13k / 25k lignes) :
-- application quasi instantanee. A revalider avant d'appliquer sur un plus
-- gros volume (memes precautions que 004 : verrou pendant l'ALTER).
-- =============================================================================

ALTER TABLE entetecommercials
  ADD COLUMN client_code_trimmed VARCHAR(255)
    GENERATED ALWAYS AS (TRIM(client_code)) STORED,
  ADD COLUMN type_norm VARCHAR(64)
    GENERATED ALWAYS AS (LOWER(TRIM(COALESCE(type, '')))) STORED,
  ADD COLUMN doc_date DATE
    GENERATED ALWAYS AS (CAST(date AS DATE)) STORED,
  ADD COLUMN effective_doc_date DATE
    GENERATED ALWAYS AS (COALESCE(CAST(date AS DATE), CAST(created_at AS DATE))) STORED;

CREATE INDEX idx_ec_reco_type_client_date
  ON entetecommercials (type_norm, client_code_trimmed, effective_doc_date);

CREATE INDEX idx_ec_hist_client_date
  ON entetecommercials (client_code_trimmed, type, doc_date);

ALTER TABLE paiements
  ADD COLUMN client_code_trimmed VARCHAR(255)
    GENERATED ALWAYS AS (TRIM(client_code)) STORED;

CREATE INDEX idx_paiements_client_date
  ON paiements (client_code_trimmed, date);

-- -----------------------------------------------------------------------------
-- VERIFICATION (avant / apres) : le plan doit passer de "ALL" (full scan) a
-- "range" / "ref" sur les nouveaux index.
-- -----------------------------------------------------------------------------
-- EXPLAIN
-- SELECT e.client_code FROM entetecommercials e
-- WHERE e.deleted_at IS NULL
--   AND e.type_norm IN ('bl','blf','avoir')
--   AND e.effective_doc_date <= CURDATE()
--   AND e.client_code_trimmed IN ('00123','00456');
--
-- EXPLAIN
-- SELECT p.id FROM paiements p
-- WHERE p.deleted_at IS NULL AND p.date IS NOT NULL
--   AND p.date <= CURDATE()
--   AND p.client_code_trimmed IN ('00123','00456');
