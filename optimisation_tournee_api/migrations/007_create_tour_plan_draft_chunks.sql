CREATE TABLE IF NOT EXISTS tour_plan_draft_chunks (
  draft_code VARCHAR(64) NOT NULL,
  part_index INT UNSIGNED NOT NULL,
  data MEDIUMTEXT CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  PRIMARY KEY (draft_code, part_index),
  CONSTRAINT fk_plan_draft_chunks FOREIGN KEY (draft_code)
    REFERENCES tour_plan_drafts (draft_code) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
