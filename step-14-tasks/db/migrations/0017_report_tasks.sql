-- 0017_report_tasks.sql
--
-- REPORTS AS MCP TASKS (step 14). generate_sales_report returns a Tasks
-- extension task handle (the Workflow instance ID), and tasks/get maps the
-- run's row here and the Workflow instance to a task status. This migration
-- adds what that needs:
--   - months: how many months the report covers, ending on 31 December of
--     `year` (12 = the calendar year, as in step 13; up to 24);
--   - pages_total / pages_done / orders_counted: real progress from the
--     Workflow's page steps, for the task's statusMessage and the widget;
--   - confirm_*: the one confirmation a report over 12 months asks for
--     (status awaiting_confirmation, shown as input_required), and who
--     answered it and how;
--   - cancelled_*: a cancelled run (tasks/cancel, a declined confirmation, a
--     starter removed while the task waited) and why, in plain words;
--   - two new statuses, awaiting_confirmation and cancelled.
--
-- ADDITIVE ONLY. Step 14 shares the step-11 branch (and step 10's enterprise
-- database) with steps 10 to 13, whose code must keep working:
--   - every new column is nullable or has a default, so step 13's INSERT
--     (which names its own columns) still works and its rows get months = 12;
--   - the status check is REPLACED BY A SUPERSET: every status step 13 writes
--     is still allowed; only step 14 writes the two new ones;
--   - step 13's code never reads the new columns.

ALTER TABLE public.reports DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE public.reports ADD CONSTRAINT reports_status_check CHECK (status IN (
  'queued', 'awaiting_confirmation', 'reading', 'computing', 'saved', 'awaiting_approval',
  'publishing', 'published', 'refused', 'expired', 'failed', 'cancelled'));

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS months           integer NOT NULL DEFAULT 12 CHECK (months BETWEEN 1 AND 24),
  ADD COLUMN IF NOT EXISTS via_task         boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS orders_counted   integer CHECK (orders_counted IS NULL OR orders_counted >= 0),
  ADD COLUMN IF NOT EXISTS pages_total      integer CHECK (pages_total IS NULL OR pages_total >= 0),
  ADD COLUMN IF NOT EXISTS pages_done       integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0),
  ADD COLUMN IF NOT EXISTS confirm_key      text    CHECK (confirm_key IS NULL OR confirm_key ~ '^[a-z_]{1,40}$'),
  ADD COLUMN IF NOT EXISTS confirm_message  text    CHECK (confirm_message IS NULL OR length(confirm_message) BETWEEN 1 AND 500),
  ADD COLUMN IF NOT EXISTS confirmed_by     text    CHECK (confirmed_by IS NULL OR btrim(confirmed_by) <> ''),
  ADD COLUMN IF NOT EXISTS confirm_answer   text    CHECK (confirm_answer IS NULL OR confirm_answer IN ('yes', 'no')),
  ADD COLUMN IF NOT EXISTS cancelled_by     text    CHECK (cancelled_by IS NULL OR btrim(cancelled_by) <> ''),
  ADD COLUMN IF NOT EXISTS cancelled_reason text    CHECK (cancelled_reason IS NULL OR length(cancelled_reason) BETWEEN 1 AND 500);

-- A cancelled run always says why (and only a cancelled run does).
ALTER TABLE public.reports DROP CONSTRAINT IF EXISTS reports_cancelled_reason_check;
ALTER TABLE public.reports ADD CONSTRAINT reports_cancelled_reason_check
  CHECK ((status = 'cancelled') = (cancelled_reason IS NOT NULL));

COMMENT ON COLUMN public.reports.months IS
  'How many months the report covers, ending 31 December of year. 12 = the calendar year.';
COMMENT ON COLUMN public.reports.confirm_key IS
  'The inputRequests key of the one confirmation this run asked for (tasks/get, tasks/update).';
COMMENT ON COLUMN public.reports.cancelled_reason IS
  'Why the run was cancelled, in plain words (status = cancelled). NULL otherwise.';
