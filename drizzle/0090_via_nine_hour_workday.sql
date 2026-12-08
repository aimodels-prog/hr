-- Align VIA's current company, attendance and timesheet settings.
-- Do not update historical attendance, timesheet approvals or payroll records.
UPDATE app_settings s
SET standard_daily_hours = 9, standard_weekly_hours = 45,
    updated_at = now(), record_version = s.record_version + 1
FROM organisations o
WHERE o.id = s.organisation_id AND o.slug = 'via-international'
  AND s.archived_at IS NULL
  AND (s.standard_daily_hours <> 9 OR s.standard_weekly_hours <> 45);
--> statement-breakpoint
UPDATE attendance_policies p
SET standard_daily_hours = 9, updated_at = now(), record_version = p.record_version + 1
FROM organisations o
WHERE o.id = p.organisation_id AND o.slug = 'via-international'
  AND p.archived_at IS NULL AND p.standard_daily_hours <> 9;
--> statement-breakpoint
UPDATE timesheet_settings s
SET standard_daily_hours = 9, updated_at = now(), record_version = s.record_version + 1
FROM organisations o
WHERE o.id = s.organisation_id AND o.slug = 'via-international'
  AND s.archived_at IS NULL
  AND s.standard_daily_hours <> 9;
