-- Shortlist folders are mutable, versioned tenant records just like candidate applications.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE OR REPLACE TRIGGER via_hr_record_version_guard
BEFORE UPDATE ON public.candidate_shortlist_folders
FOR EACH ROW EXECUTE FUNCTION public.via_hr_enforce_record_version();
