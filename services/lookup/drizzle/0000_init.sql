CREATE SEQUENCE "public"."card_versions_rev_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"dob_hash" text NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "candidates_exam_roll_uq" UNIQUE("exam_id","roll_no")
);
--> statement-breakpoint
CREATE TABLE "card_runs" (
	"exam_id" text NOT NULL,
	"run_id" text NOT NULL,
	"total" integer NOT NULL,
	"done" integer NOT NULL,
	"failed" integer NOT NULL,
	"rate_per_sec" double precision DEFAULT 0 NOT NULL,
	"state" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_runs_exam_id_run_id_pk" PRIMARY KEY("exam_id","run_id"),
	CONSTRAINT "card_runs_state_ck" CHECK ("card_runs"."state" IN ('RUNNING','COMPLETED'))
);
--> statement-breakpoint
CREATE TABLE "card_versions" (
	"token" text NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"version" integer NOT NULL,
	"issued_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"superseded_at" timestamp with time zone,
	"reason" text,
	"status" text GENERATED ALWAYS AS ((CASE WHEN invalidated_at IS NOT NULL AND reason = 'WITHDRAWN' THEN 'WITHDRAWN' WHEN invalidated_at IS NOT NULL OR superseded_at IS NOT NULL THEN 'SUPERSEDED' ELSE 'VALID' END)) STORED NOT NULL,
	"centre_name" text,
	"district" text,
	"shift_label" text,
	"shift_date" text,
	"shift_start" text,
	"detail" jsonb,
	"rev" bigint DEFAULT nextval('card_versions_rev_seq') NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_versions_exam_id_token_pk" PRIMARY KEY("exam_id","token"),
	CONSTRAINT "card_versions_candidate_version_uq" UNIQUE("exam_id","candidate_id","version"),
	CONSTRAINT "card_versions_version_ck" CHECK ("card_versions"."version" > 0),
	CONSTRAINT "card_versions_reason_ck" CHECK ("card_versions"."reason" IS NULL OR "card_versions"."reason" IN ('SEAT_CHANGED','PHOTO_UPDATED','WITHDRAWN','REISSUED')),
	CONSTRAINT "card_versions_reason_pairs_invalidation_ck" CHECK (("card_versions"."invalidated_at" IS NULL) = ("card_versions"."reason" IS NULL)),
	CONSTRAINT "card_versions_has_a_fact_ck" CHECK ("card_versions"."issued_at" IS NOT NULL OR "card_versions"."invalidated_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "cards_current" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"state" text NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"token" text,
	"ordinal" integer,
	"run_id" text,
	"queued_at" timestamp with time zone,
	"centre" jsonb,
	"shift" jsonb,
	"seat_no" integer,
	"accommodations" jsonb,
	"issued_at" timestamp with time zone,
	"invalidated_at" timestamp with time zone,
	"reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cards_current_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "cards_current_state_ck" CHECK ("cards_current"."state" IN ('QUEUED','ISSUED','REPLACED','WITHDRAWN')),
	CONSTRAINT "cards_current_issued_has_token_ck" CHECK ("cards_current"."state" <> 'ISSUED' OR ("cards_current"."token" IS NOT NULL AND "cards_current"."version" > 0)),
	CONSTRAINT "cards_current_queued_is_version_zero_ck" CHECK ("cards_current"."state" <> 'QUEUED' OR "cards_current"."version" = 0)
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"address" text NOT NULL,
	"status" text NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	"source_id" text NOT NULL,
	CONSTRAINT "centres_exam_id_centre_id_pk" PRIMARY KEY("exam_id","centre_id")
);
--> statement-breakpoint
CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_name" text NOT NULL,
	"year" integer NOT NULL,
	"shifts" jsonb NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"kind" text,
	"status" text DEFAULT 'STAGING' NOT NULL,
	"publish_at" timestamp with time zone,
	"count" integer,
	"received" integer DEFAULT 0 NOT NULL,
	"digest" text,
	"reason" text,
	"changed_count" integer,
	"key_version" integer,
	"spec_version" integer,
	"norm_run_id" text,
	"previous_revision" integer,
	"published_at" timestamp with time zone,
	"withdrawn_reason" text,
	"ready_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_revisions_exam_id_revision_pk" PRIMARY KEY("exam_id","revision"),
	CONSTRAINT "result_revisions_status_ck" CHECK ("result_revisions"."status" IN ('STAGING','READY','WITHDRAWN')),
	CONSTRAINT "result_revisions_kind_ck" CHECK ("result_revisions"."kind" IS NULL OR "result_revisions"."kind" IN ('INITIAL','CORRECTION')),
	CONSTRAINT "result_revisions_revision_ck" CHECK ("result_revisions"."revision" > 0),
	CONSTRAINT "result_revisions_counts_ck" CHECK ("result_revisions"."received" >= 0 AND ("result_revisions"."count" IS NULL OR "result_revisions"."count" >= 0)),
	CONSTRAINT "result_revisions_ready_is_complete_ck" CHECK ("result_revisions"."status" <> 'READY' OR ("result_revisions"."count" IS NOT NULL AND "result_revisions"."publish_at" IS NOT NULL AND "result_revisions"."received" = "result_revisions"."count"))
);
--> statement-breakpoint
CREATE TABLE "result_rows" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"roll_no" text NOT NULL,
	"candidate_id" text NOT NULL,
	"doc" jsonb NOT NULL,
	CONSTRAINT "result_rows_exam_id_revision_roll_no_pk" PRIMARY KEY("exam_id","revision","roll_no"),
	CONSTRAINT "result_rows_candidate_uq" UNIQUE("exam_id","revision","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "timeline" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"trace_id" text NOT NULL,
	"source_id" text NOT NULL,
	CONSTRAINT "timeline_source_uq" UNIQUE("exam_id","source_id","candidate_id","kind")
);
--> statement-breakpoint
CREATE TABLE "idempotency_keys" (
	"scope" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"status" integer,
	"response" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "idempotency_keys_scope_key_pk" PRIMARY KEY("scope","key")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"message_id" text NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"exchange" text NOT NULL,
	"routing_key" text NOT NULL,
	"priority" smallint DEFAULT 0 NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "result_rows" ADD CONSTRAINT "result_rows_revision_fk" FOREIGN KEY ("exam_id","revision") REFERENCES "public"."result_revisions"("exam_id","revision") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "card_versions_token_idx" ON "card_versions" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "card_versions_one_valid_per_candidate" ON "card_versions" USING btree ("exam_id","candidate_id") WHERE status = 'VALID';--> statement-breakpoint
CREATE INDEX "card_versions_invalidated_idx" ON "card_versions" USING btree ("exam_id") WHERE invalidated_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "cards_current_roll_idx" ON "cards_current" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "timeline_candidate_idx" ON "timeline" USING btree ("exam_id","candidate_id","at","seq");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;