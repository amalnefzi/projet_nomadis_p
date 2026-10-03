CREATE TABLE IF NOT EXISTS tour_plan_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  draft_code VARCHAR(64) NOT NULL UNIQUE,
  mode VARCHAR(20) NOT NULL,
  source_engine VARCHAR(32) NOT NULL,
  date_from DATE NOT NULL,
  date_to DATE NOT NULL,
  commercial_codes_json JSON NOT NULL,
  request_json JSON NOT NULL,
  snapshot_json JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_plan_drafts_dates (mode, date_from, date_to, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
