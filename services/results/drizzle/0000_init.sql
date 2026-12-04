CREATE TABLE "candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"dob" text NOT NULL,
	"post_prefs" text[] DEFAULT '{}'::text[] NOT NULL,
	"submitted_at" text NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	CONSTRAINT "candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "exams_seen" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"short_name" text,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "key_state" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"latest_version" integer,
	"final_version" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "marks_in" (
	"exam_id" text NOT NULL,
	"norm_run_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" integer NOT NULL,
	"raw_x100" integer NOT NULL,
	"normalised_x100" integer NOT NULL,
	"wrong" integer NOT NULL,
	"correct" integer NOT NULL,
	"blank" integer NOT NULL,
	"key_version" integer NOT NULL,
	"spec_version" integer NOT NULL,
	"sheet_id" text NOT NULL,
	"image_key" text NOT NULL,
	"explain" jsonb,
	CONSTRAINT "marks_in_exam_id_norm_run_id_candidate_id_pk" PRIMARY KEY("exam_id","norm_run_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "merit" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"rank" integer NOT NULL,
	"position" integer NOT NULL,
	"normalised_x100" integer NOT NULL,
	"raw_x100" integer NOT NULL,
	"wrong" integer NOT NULL,
	"shift" integer NOT NULL,
	"dob" text NOT NULL,
	CONSTRAINT "merit_exam_id_revision_candidate_id_pk" PRIMARY KEY("exam_id","revision","candidate_id"),
	CONSTRAINT "merit_rank_ck" CHECK ("merit"."rank" >= 1 and "merit"."rank" <= "merit"."position")
);
--> statement-breakpoint
CREATE TABLE "norm_runs_seen" (
	"norm_run_id" text NOT NULL,
	"exam_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"spec_version" integer NOT NULL,
	"final" boolean NOT NULL,
	"input_digest" text NOT NULL,
	"eligible" integer NOT NULL,
	"stats" jsonb NOT NULL,
	"seen_seq" bigserial NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "norm_runs_seen_exam_id_norm_run_id_pk" PRIMARY KEY("exam_id","norm_run_id")
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"exam_id" text NOT NULL,
	"post_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"dept_name" text NOT NULL,
	"title" text NOT NULL,
	"vacancies" integer NOT NULL,
	"source_at" timestamp with time zone NOT NULL,
	CONSTRAINT "posts_exam_id_post_id_pk" PRIMARY KEY("exam_id","post_id"),
	CONSTRAINT "posts_vacancies_nonneg" CHECK ("posts"."vacancies" >= 0)
);
--> statement-breakpoint
CREATE TABLE "revision_posts" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"post_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"dept_name" text NOT NULL,
	"title" text NOT NULL,
	"vacancies" integer NOT NULL,
	CONSTRAINT "revision_posts_exam_id_revision_post_id_pk" PRIMARY KEY("exam_id","revision","post_id"),
	CONSTRAINT "revision_posts_vacancies_nonneg" CHECK ("revision_posts"."vacancies" >= 0)
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	"norm_run_id" text NOT NULL,
	"key_version" integer NOT NULL,
	"spec_version" integer NOT NULL,
	"count" integer,
	"digest" text,
	"reason" text,
	"previous_revision" integer,
	"changed_count" integer DEFAULT 0 NOT NULL,
	"tie_groups" integer DEFAULT 0 NOT NULL,
	"tie_candidates" integer DEFAULT 0 NOT NULL,
	"lookup_ready" boolean DEFAULT false NOT NULL,
	"pages_total" integer DEFAULT 0 NOT NULL,
	"pages_emitted" integer DEFAULT 0 NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"staged_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"withdraw_reason" text,
	"overdue_alerted_at" timestamp with time zone,
	"idempotency_key" text,
	"wall_created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"touched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "revisions_exam_id_revision_pk" PRIMARY KEY("exam_id","revision"),
	CONSTRAINT "revisions_number_pos" CHECK ("revisions"."revision" >= 1),
	CONSTRAINT "revisions_kind_ck" CHECK ("revisions"."kind" in ('INITIAL','CORRECTION')),
	CONSTRAINT "revisions_status_ck" CHECK ("revisions"."status" in ('STAGING','STAGED','PUBLISHED','WITHDRAWN','SUPERSEDED')),
	CONSTRAINT "revisions_reason_ck" CHECK ("revisions"."revision" = 1 or ("revisions"."reason" is not null and btrim("revisions"."reason") <> '')),
	CONSTRAINT "revisions_previous_ck" CHECK (("revisions"."kind" = 'INITIAL' and "revisions"."previous_revision" is null) or ("revisions"."kind" = 'CORRECTION' and "revisions"."previous_revision" is not null and "revisions"."previous_revision" < "revisions"."revision")),
	CONSTRAINT "revisions_sealed_ck" CHECK ("revisions"."status" in ('STAGING','WITHDRAWN') or ("revisions"."digest" is not null and "revisions"."count" is not null)),
	CONSTRAINT "revisions_published_ck" CHECK (("revisions"."status" in ('PUBLISHED','SUPERSEDED')) = ("revisions"."published_at" is not null)),
	CONSTRAINT "revisions_published_after_minute_ck" CHECK ("revisions"."published_at" is null or "revisions"."published_at" >= "revisions"."publish_at"),
	CONSTRAINT "revisions_published_ready_ck" CHECK ("revisions"."status" not in ('PUBLISHED','SUPERSEDED') or "revisions"."lookup_ready"),
	CONSTRAINT "revisions_withdrawn_ck" CHECK ("revisions"."status" <> 'WITHDRAWN' or ("revisions"."withdraw_reason" is not null and btrim("revisions"."withdraw_reason") <> '')),
	CONSTRAINT "revisions_pages_ck" CHECK ("revisions"."pages_emitted" >= 0 and "revisions"."pages_emitted" <= "revisions"."pages_total")
);
--> statement-breakpoint
CREATE TABLE "selections" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"dept_id" text NOT NULL,
	"post_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "selections_exam_id_revision_candidate_id_pk" PRIMARY KEY("exam_id","revision","candidate_id")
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
ALTER TABLE "merit" ADD CONSTRAINT "merit_revision_fk" FOREIGN KEY ("exam_id","revision") REFERENCES "public"."revisions"("exam_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "revision_posts" ADD CONSTRAINT "revision_posts_revision_fk" FOREIGN KEY ("exam_id","revision") REFERENCES "public"."revisions"("exam_id","revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "selections" ADD CONSTRAINT "selections_merit_fk" FOREIGN KEY ("exam_id","revision","candidate_id") REFERENCES "public"."merit"("exam_id","revision","candidate_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "selections" ADD CONSTRAINT "selections_post_fk" FOREIGN KEY ("exam_id","revision","post_id") REFERENCES "public"."revision_posts"("exam_id","revision","post_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "candidates_roll_uq" ON "candidates" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE UNIQUE INDEX "merit_position_uq" ON "merit" USING btree ("exam_id","revision","position");--> statement-breakpoint
CREATE UNIQUE INDEX "merit_roll_uq" ON "merit" USING btree ("exam_id","revision","roll_no");--> statement-breakpoint
CREATE INDEX "norm_runs_seen_exam_idx" ON "norm_runs_seen" USING btree ("exam_id","seen_seq");--> statement-breakpoint
CREATE UNIQUE INDEX "revisions_one_in_flight_uq" ON "revisions" USING btree ("exam_id") WHERE "revisions"."status" in ('STAGING','STAGED');--> statement-breakpoint
CREATE UNIQUE INDEX "revisions_one_live_uq" ON "revisions" USING btree ("exam_id") WHERE "revisions"."status" = 'PUBLISHED';--> statement-breakpoint
CREATE UNIQUE INDEX "revisions_idem_uq" ON "revisions" USING btree ("exam_id","idempotency_key") WHERE "revisions"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "revisions_status_idx" ON "revisions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "selections_post_idx" ON "selections" USING btree ("exam_id","revision","post_id");--> statement-breakpoint
CREATE INDEX "selections_dept_idx" ON "selections" USING btree ("exam_id","revision","dept_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;