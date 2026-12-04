CREATE TABLE "applications" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text,
	"roll_seq" integer,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"profile" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fee_status" text DEFAULT 'PENDING' NOT NULL,
	"waived" boolean DEFAULT false NOT NULL,
	"fee_ref" text,
	"seeded" boolean DEFAULT false NOT NULL,
	"submitted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"withdraw_reason" text,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"photo_sha256" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "applications_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "applications_exam_roll_no_uq" UNIQUE("exam_id","roll_no"),
	CONSTRAINT "applications_exam_roll_seq_uq" UNIQUE("exam_id","roll_seq"),
	CONSTRAINT "applications_status_valid" CHECK ("applications"."status" in ('DRAFT', 'SUBMITTED', 'COMPLETE', 'WITHDRAWN')),
	CONSTRAINT "applications_fee_status_valid" CHECK ("applications"."fee_status" in ('PENDING', 'PAID', 'WAIVED', 'SEEDED')),
	CONSTRAINT "applications_roll_consistent" CHECK (("applications"."roll_no" is null and "applications"."roll_seq" is null) or ("applications"."roll_seq" > 0 and "applications"."roll_no" = 'SG26' || case when "applications"."roll_seq" < 1000000 then lpad("applications"."roll_seq"::text, 6, '0') else "applications"."roll_seq"::text end)),
	CONSTRAINT "applications_roll_after_draft" CHECK ("applications"."status" = 'DRAFT' or "applications"."roll_no" is not null),
	CONSTRAINT "applications_submitted_has_inputs" CHECK ("applications"."status" = 'DRAFT' or ("applications"."submitted_at" is not null and "applications"."photo_key" is not null)),
	CONSTRAINT "applications_complete_is_paid" CHECK ("applications"."status" <> 'COMPLETE' or ("applications"."fee_status" in ('PAID', 'WAIVED', 'SEEDED') and "applications"."completed_at" is not null)),
	CONSTRAINT "applications_unpaid_until_complete" CHECK ("applications"."status" not in ('DRAFT', 'SUBMITTED') or "applications"."fee_status" = 'PENDING'),
	CONSTRAINT "applications_completed_at_scope" CHECK ("applications"."completed_at" is null or "applications"."status" in ('COMPLETE', 'WITHDRAWN')),
	CONSTRAINT "applications_withdrawn_marked" CHECK (("applications"."status" = 'WITHDRAWN') = ("applications"."withdrawn_at" is not null)),
	CONSTRAINT "applications_photo_consistent" CHECK (("applications"."photo_key" is null and "applications"."photo_version" = 0 and "applications"."photo_sha256" is null) or ("applications"."photo_key" is not null and "applications"."photo_version" >= 1 and "applications"."photo_sha256" is not null)),
	CONSTRAINT "applications_waived_matches_fee" CHECK ("applications"."seeded" or "applications"."waived" = ("applications"."fee_status" = 'WAIVED')),
	CONSTRAINT "applications_seeded_flag" CHECK ("applications"."seeded" = ("applications"."fee_status" = 'SEEDED'))
);
--> statement-breakpoint
CREATE TABLE "completed_emitted" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"event_id" uuid NOT NULL,
	"emitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "completed_emitted_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "exams" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_name" text NOT NULL,
	"year" integer NOT NULL,
	"config" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exams_id_format" CHECK ("exams"."id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$')
);
--> statement-breakpoint
CREATE TABLE "roll_counters" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"next" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "roll_counters_next_positive" CHECK ("roll_counters"."next" >= 1)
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
ALTER TABLE "applications" ADD CONSTRAINT "applications_exam_id_exams_id_fk" FOREIGN KEY ("exam_id") REFERENCES "public"."exams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "completed_emitted" ADD CONSTRAINT "completed_emitted_application_fk" FOREIGN KEY ("exam_id","candidate_id") REFERENCES "public"."applications"("exam_id","candidate_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roll_counters" ADD CONSTRAINT "roll_counters_exam_id_exams_id_fk" FOREIGN KEY ("exam_id") REFERENCES "public"."exams"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "applications_organic_roll_idx" ON "applications" USING btree ("exam_id","roll_seq") WHERE "applications"."seeded" = false and "applications"."roll_seq" is not null;--> statement-breakpoint
CREATE INDEX "completed_emitted_event_idx" ON "completed_emitted" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;