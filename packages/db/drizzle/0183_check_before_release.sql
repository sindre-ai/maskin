-- Check before release (bet "Mandates, autonomy and trace for every actor", task 3).
--
-- check_results holds what a checker found on the exact text of a draft; the send gate reads it.
-- check_eval_cases holds the replay set and the shadow check: one case per person verdict with
-- what the checker would have said. The gate never reads it.
--
-- Both tables are new and empty, so no lock or backfill concern. Row-level security is on
-- because 0111_enable_rls_public_tables ran before these tables existed.
-- Down: drizzle/down/0183_check_before_release_down.sql.
CREATE TABLE IF NOT EXISTS "check_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"object_id" uuid NOT NULL,
	"content_hash" text NOT NULL,
	"kind" text NOT NULL,
	"checker_actor_id" uuid NOT NULL REFERENCES "actors"("id"),
	"author_actor_id" uuid REFERENCES "actors"("id"),
	"verdict" text NOT NULL,
	"checks" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_results_verdict_check" CHECK ("verdict" IN ('pass','fail','unknown'))
);
--> statement-breakpoint
ALTER TABLE "check_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "check_results_object_idx" ON "check_results" USING btree ("workspace_id", "object_id", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "check_eval_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
	"kind" text NOT NULL,
	"object_id" uuid NOT NULL,
	"source" text NOT NULL,
	"proposed_text" text,
	"final_text" text,
	"person_verdict" text NOT NULL,
	"meaning_changed" boolean,
	"checker_verdict" text,
	"checks" jsonb,
	"unknown_reason" text,
	"answered_by" uuid REFERENCES "actors"("id"),
	"judged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_eval_cases_source_check" CHECK ("source" IN ('ask_card','past_draft','rehearsal')),
	CONSTRAINT "check_eval_cases_person_verdict_check" CHECK ("person_verdict" IN ('as_is','edited','rejected')),
	CONSTRAINT "check_eval_cases_checker_verdict_check" CHECK ("checker_verdict" IS NULL OR "checker_verdict" IN ('pass','fail','unknown'))
);
--> statement-breakpoint
ALTER TABLE "check_eval_cases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "check_eval_cases_object_idx" ON "check_eval_cases" USING btree ("workspace_id", "object_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "check_eval_cases_kind_idx" ON "check_eval_cases" USING btree ("workspace_id", "kind", "created_at");
