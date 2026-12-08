CREATE TABLE "candidate_shortlist_pool_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL,
	"folder_id" uuid NOT NULL,
	"candidate_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid NOT NULL
);
--> statement-breakpoint
ALTER TABLE "candidate_shortlist_pool_members" ADD CONSTRAINT "shortlist_pool_folder_fk" FOREIGN KEY ("organisation_id","folder_id") REFERENCES "public"."candidate_shortlist_folders"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "candidates_org_id_uidx" ON "candidates" USING btree ("organisation_id","id");--> statement-breakpoint
ALTER TABLE "candidate_shortlist_pool_members" ADD CONSTRAINT "shortlist_pool_candidate_fk" FOREIGN KEY ("organisation_id","candidate_id") REFERENCES "public"."candidates"("organisation_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "shortlist_pool_folder_candidate_uidx" ON "candidate_shortlist_pool_members" USING btree ("organisation_id","folder_id","candidate_id");--> statement-breakpoint
CREATE INDEX "shortlist_pool_candidate_idx" ON "candidate_shortlist_pool_members" USING btree ("organisation_id","candidate_id");
