-- Per-source schedule: the scheduler claims sources whose next_collect_at has passed.
ALTER TABLE sources
  ADD COLUMN collect_interval_minutes   integer NOT NULL DEFAULT 1440 CHECK (collect_interval_minutes > 0),
  ADD COLUMN next_collect_at            timestamptz,   -- NULL = due immediately
  ADD COLUMN last_collect_requested_at  timestamptz;
CREATE INDEX sources_due_idx ON sources (next_collect_at NULLS FIRST) WHERE enabled;

-- One row per collection attempt for a source: the audit trail (and, in Epic 9, the health dashboard).
CREATE TABLE collect_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id     text NOT NULL REFERENCES sources(id),
  requested_by  text NOT NULL CHECK (requested_by IN ('scheduler', 'manual')),
  status        text NOT NULL DEFAULT 'requested'
                CHECK (status IN ('requested', 'running', 'succeeded', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  requested_at  timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  items_found   integer,
  items_new     integer,
  error         text
);
CREATE INDEX collect_runs_source_idx ON collect_runs (source_id, requested_at DESC);
-- Runs that never finished: monitoring looks here for stuck work.
CREATE INDEX collect_runs_open_idx ON collect_runs (requested_at) WHERE status IN ('requested', 'running');

-- The real sources have no collector yet (Epic 4). Don't schedule them until one exists;
-- flip `enabled` to true when a collector goes live.
UPDATE sources SET enabled = false WHERE kind <> 'manual';
