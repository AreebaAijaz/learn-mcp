-- 0016_report_failure_reason
--
-- Step 13: why a report run failed, in plain words, so get_report_status can
-- tell the user. The Workflows engine reports a step's NonRetryableError only
-- as "a step threw an NonRetryableError", without our message, so the
-- Workflow records the reason itself when it marks the run failed.
--
-- ADDITIVE ONLY: one nullable column on step 13's own table. Steps 10 to 12
-- never read public.reports. The connector role already has UPDATE on it (0015).

ALTER TABLE public.reports
  ADD COLUMN failure_reason text CHECK (failure_reason IS NULL OR length(failure_reason) BETWEEN 1 AND 500);

COMMENT ON COLUMN public.reports.failure_reason IS
  'Why the run failed, in plain words (set with status = failed). NULL otherwise.';
