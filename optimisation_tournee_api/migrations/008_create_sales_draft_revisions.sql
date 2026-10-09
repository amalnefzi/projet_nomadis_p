-- Prerequisite: 006_create_tour_plan_drafts.sql.
-- Also initialized lazily by sales_draft_editing_service before transactions.
CREATE TABLE IF NOT EXISTS sales_draft_revisions (
  parent_code VARCHAR(64) NOT NULL PRIMARY KEY,
  child_code VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (parent_code) REFERENCES tour_plan_drafts(draft_code),
  FOREIGN KEY (child_code) REFERENCES tour_plan_drafts(draft_code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS sales_planning_day_locks (
  planned_date DATE NOT NULL PRIMARY KEY
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
