CREATE TABLE "candidate_shortlist_folders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid NOT NULL,
	"archived_at" timestamp with time zone,
	"record_version" integer DEFAULT 1 NOT NULL,
	"organisation_id" uuid NOT NULL,
	"name" text NOT NULL,
	CONSTRAINT "candidate_shortlist_folder_name_length" CHECK (char_length(btrim("candidate_shortlist_folders"."name")) BETWEEN 1 AND 80)
);
--> statement-breakpoint
ALTER TABLE "candidate_applications" ADD COLUMN "shortlist_folder_id" uuid;--> statement-breakpoint
ALTER TABLE "candidates" ADD COLUMN "first_viewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "candidate_shortlist_folders" ADD CONSTRAINT "candidate_shortlist_folders_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_shortlist_folders_org_id_uidx" ON "candidate_shortlist_folders" USING btree ("organisation_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "candidate_shortlist_folders_org_name_uidx" ON "candidate_shortlist_folders" USING btree ("organisation_id",lower(btrim("name"))) WHERE "candidate_shortlist_folders"."archived_at" IS NULL;--> statement-breakpoint
ALTER TABLE "candidate_applications" ADD CONSTRAINT "candidate_applications_shortlist_folder_fk" FOREIGN KEY ("organisation_id","shortlist_folder_id") REFERENCES "public"."candidate_shortlist_folders"("organisation_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "candidate_applications_shortlist_folder_idx" ON "candidate_applications" USING btree ("organisation_id","shortlist_folder_id");