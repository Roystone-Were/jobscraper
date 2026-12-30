-- Date-range queries on seen_jobs scanned the whole table on every run, heading
-- for D1's free limit of 5 million rows read a day.
CREATE INDEX IF NOT EXISTS idx_seen_jobs_first_seen ON seen_jobs (first_seen);
