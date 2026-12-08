-- Attendance is comparable for VIA from 1 November 2026.
-- This controls ranking coverage only; keep attendance, leave and payroll history.
UPDATE app_settings s
SET additional_settings = COALESCE(s.additional_settings, '{}'::jsonb)
      || jsonb_build_object('attendanceLeaderboardStartsOn', '2026-11-01'),
    updated_at = now(),
    record_version = s.record_version + 1
FROM organisations o
WHERE o.id = s.organisation_id
  AND o.slug = 'via-international'
  AND s.archived_at IS NULL
  AND NOT (COALESCE(s.additional_settings, '{}'::jsonb) ? 'attendanceLeaderboardStartsOn');
