CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"marking" jsonb NOT NULL,
	"questions_per_shift" integer DEFAULT 150 NOT NULL,
	"options" text[] NOT NULL,
	"shifts" integer[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "key_entries" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"q" smallint NOT NULL,
	"answers" text NOT NULL,
	CONSTRAINT "key_entries_exam_id_version_shift_q_pk" PRIMARY KEY("exam_id","version","shift","q"),
	CONSTRAINT "key_entries_answers_ck" CHECK ("key_entries"."answers" ~ '^(!|[A-Z]+)$')
);
--> statement-breakpoint
CREATE TABLE "key_finals" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"finalised_at" timestamp with time zone NOT NULL,
	CONSTRAINT "key_finals_exam_id_version_pk" PRIMARY KEY("exam_id","version")
);
--> statement-breakpoint
CREATE TABLE "key_sets" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"based_on" integer,
	"reason" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "key_sets_exam_id_version_pk" PRIMARY KEY("exam_id","version"),
	CONSTRAINT "key_sets_status_ck" CHECK ("key_sets"."status" in ('PROVISIONAL', 'REVISED'))
);
--> statement-breakpoint
CREATE TABLE "norm_marks" (
	"exam_id" text NOT NULL,
	"norm_run_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sheet_rev" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" smallint NOT NULL,
	"key_version" integer NOT NULL,
	"spec_version" integer NOT NULL,
	"raw_x100" integer NOT NULL,
	"correct" smallint NOT NULL,
	"wrong" smallint NOT NULL,
	"blank" smallint NOT NULL,
	"bonus" smallint NOT NULL,
	"normalised_x100" integer NOT NULL,
	CONSTRAINT "norm_marks_norm_run_id_sheet_id_pk" PRIMARY KEY("norm_run_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "norm_runs" (
	"norm_run_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"run_seq" bigserial NOT NULL,
	"key_version" integer NOT NULL,
	"spec_version" integer NOT NULL,
	"final" boolean NOT NULL,
	"state" text NOT NULL,
	"trigger" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"input_digest" text,
	"eligible_count" integer,
	"stats" jsonb,
	"computed_at" timestamp with time zone,
	"batches_total" integer,
	"batches_emitted" integer DEFAULT 0 NOT NULL,
	"emit_cursor" text,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_real_at" timestamp with time zone DEFAULT now() NOT NULL,
	"alerted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"fail_reason" text,
	CONSTRAINT "norm_runs_seq_uq" UNIQUE("run_seq"),
	CONSTRAINT "norm_runs_state_ck" CHECK ("norm_runs"."state" in ('RUNNING', 'DONE', 'FAILED')),
	CONSTRAINT "norm_runs_done_ck" CHECK ("norm_runs"."state" <> 'DONE' or ("norm_runs"."computed_at" is not null and "norm_runs"."batches_emitted" = "norm_runs"."batches_total" and "norm_runs"."input_digest" is not null)),
	CONSTRAINT "norm_runs_failed_ck" CHECK (("norm_runs"."state" = 'FAILED') = ("norm_runs"."fail_reason" is not null))
);
--> statement-breakpoint
CREATE TABLE "norm_specs" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"spec" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "norm_specs_exam_id_version_pk" PRIMARY KEY("exam_id","version"),
	CONSTRAINT "norm_specs_reason_ck" CHECK (length(btrim("norm_specs"."reason")) > 0),
	CONSTRAINT "norm_specs_version_ck" CHECK ("norm_specs"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "published_runs" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"norm_run_id" text,
	"publish_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	CONSTRAINT "published_runs_exam_id_revision_pk" PRIMARY KEY("exam_id","revision")
);
--> statement-breakpoint
CREATE TABLE "rescore_chunks" (
	"run_id" text NOT NULL,
	"chunk_no" integer NOT NULL,
	"state" text NOT NULL,
	"sheet_lo" text NOT NULL,
	"sheet_hi" text,
	"scored" integer DEFAULT 0 NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "rescore_chunks_run_id_chunk_no_pk" PRIMARY KEY("run_id","chunk_no"),
	CONSTRAINT "rescore_chunks_state_ck" CHECK ("rescore_chunks"."state" in ('PENDING', 'DONE')),
	CONSTRAINT "rescore_chunks_done_ck" CHECK (("rescore_chunks"."state" = 'DONE') = ("rescore_chunks"."done_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "rescore_runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"state" text NOT NULL,
	"total" integer NOT NULL,
	"chunks_total" integer NOT NULL,
	"chunks_done" integer DEFAULT 0 NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_real_at" timestamp with time zone DEFAULT now() NOT NULL,
	"alerted_at" timestamp with time zone,
	CONSTRAINT "rescore_runs_version_uq" UNIQUE("exam_id","key_version"),
	CONSTRAINT "rescore_runs_state_ck" CHECK ("rescore_runs"."state" in ('RUNNING', 'SCORED', 'DONE', 'FAILED')),
	CONSTRAINT "rescore_runs_chunks_ck" CHECK ("rescore_runs"."chunks_done" >= 0 and "rescore_runs"."chunks_done" <= "rescore_runs"."chunks_total"),
	CONSTRAINT "rescore_runs_complete_ck" CHECK ("rescore_runs"."state" not in ('SCORED', 'DONE') or "rescore_runs"."chunks_done" = "rescore_runs"."chunks_total")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"exam_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"raw_x100" integer NOT NULL,
	"correct" smallint NOT NULL,
	"wrong" smallint NOT NULL,
	"blank" smallint NOT NULL,
	"bonus" smallint NOT NULL,
	"outcome" text NOT NULL,
	"sheet_rev" integer NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_exam_id_sheet_id_key_version_pk" PRIMARY KEY("exam_id","sheet_id","key_version"),
	CONSTRAINT "scores_partition_ck" CHECK (char_length("scores"."outcome") = "scores"."correct" + "scores"."wrong" + "scores"."blank" + "scores"."bonus")
);
--> statement-breakpoint
CREATE TABLE "sheet_revisions" (
	"exam_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"rev" integer NOT NULL,
	"shift" smallint NOT NULL,
	"responses" text NOT NULL,
	"response_error" text,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"read_by" text NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_revisions_exam_id_sheet_id_rev_pk" PRIMARY KEY("exam_id","sheet_id","rev"),
	CONSTRAINT "sheet_revisions_rev_ck" CHECK ("sheet_revisions"."rev" >= 1)
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"exam_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" smallint,
	"responses" text,
	"response_error" text,
	"image_key" text,
	"image_sha256" text,
	"read_by" text,
	"read_at" timestamp with time zone,
	"content_rev" integer DEFAULT 0 NOT NULL,
	"eligible" boolean DEFAULT true NOT NULL,
	"flag_reason" text,
	"voided" boolean DEFAULT false NOT NULL,
	"void_reason" text,
	"elig_at" timestamp with time zone,
	"scorable" boolean GENERATED ALWAYS AS (eligible AND NOT voided AND responses IS NOT NULL) STORED,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheets_exam_id_sheet_id_pk" PRIMARY KEY("exam_id","sheet_id"),
	CONSTRAINT "sheets_content_ck" CHECK (("sheets"."content_rev" = 0) = ("sheets"."responses" is null)),
	CONSTRAINT "sheets_read_ck" CHECK ("sheets"."responses" is null or ("sheets"."shift" is not null and "sheets"."image_key" is not null and "sheets"."image_sha256" is not null))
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
ALTER TABLE "key_entries" ADD CONSTRAINT "key_entries_version_fk" FOREIGN KEY ("exam_id","version") REFERENCES "public"."key_sets"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "norm_marks" ADD CONSTRAINT "norm_marks_norm_run_id_norm_runs_norm_run_id_fk" FOREIGN KEY ("norm_run_id") REFERENCES "public"."norm_runs"("norm_run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "norm_marks" ADD CONSTRAINT "norm_marks_sheet_revision_fk" FOREIGN KEY ("exam_id","sheet_id","sheet_rev") REFERENCES "public"."sheet_revisions"("exam_id","sheet_id","rev") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "norm_runs" ADD CONSTRAINT "norm_runs_key_set_fk" FOREIGN KEY ("exam_id","key_version") REFERENCES "public"."key_sets"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "norm_runs" ADD CONSTRAINT "norm_runs_spec_fk" FOREIGN KEY ("exam_id","spec_version") REFERENCES "public"."norm_specs"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescore_chunks" ADD CONSTRAINT "rescore_chunks_run_id_rescore_runs_run_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."rescore_runs"("run_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescore_runs" ADD CONSTRAINT "rescore_runs_key_set_fk" FOREIGN KEY ("exam_id","key_version") REFERENCES "public"."key_sets"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_sheet_revision_fk" FOREIGN KEY ("exam_id","sheet_id","sheet_rev") REFERENCES "public"."sheet_revisions"("exam_id","sheet_id","rev") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_key_set_fk" FOREIGN KEY ("exam_id","key_version") REFERENCES "public"."key_sets"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_revisions" ADD CONSTRAINT "sheet_revisions_sheet_fk" FOREIGN KEY ("exam_id","sheet_id") REFERENCES "public"."sheets"("exam_id","sheet_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "norm_marks_sheet_idx" ON "norm_marks" USING btree ("exam_id","sheet_id");--> statement-breakpoint
CREATE INDEX "norm_marks_candidate_idx" ON "norm_marks" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE UNIQUE INDEX "norm_runs_inflight_uq" ON "norm_runs" USING btree ("exam_id","key_version","spec_version","final") WHERE state = 'RUNNING';--> statement-breakpoint
CREATE INDEX "norm_runs_exam_seq_idx" ON "norm_runs" USING btree ("exam_id","run_seq");--> statement-breakpoint
CREATE INDEX "sheets_roll_idx" ON "sheets" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "sheets_candidate_idx" ON "sheets" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "sheets_scorable_idx" ON "sheets" USING btree ("exam_id","sheet_id") WHERE scorable;--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;