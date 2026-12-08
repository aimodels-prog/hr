ALTER TYPE "public"."profile_change_request_status" ADD VALUE 'Cancelled';--> statement-breakpoint
ALTER TYPE "public"."attendance_correction_status" ADD VALUE 'Cancelled';--> statement-breakpoint
ALTER TYPE "public"."overtime_claim_status" ADD VALUE 'Cancelled';--> statement-breakpoint
DROP INDEX "overtime_claims_employee_date_active_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "overtime_claims_employee_date_active_unique" ON "overtime_claims" USING btree ("employee_id","date") WHERE "overtime_claims"."archived_at" IS NULL AND "overtime_claims"."status" IN ('Pending Pre-authorisation', 'Pre-authorised', 'Pending Manager', 'Pending HR', 'Approved');