CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"objection_fee_paise" integer DEFAULT 10000 NOT NULL,
	"questions_per_shift" integer DEFAULT 150 NOT NULL,
	"options" text[] NOT NULL,
	"shifts" integer[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "key_changes" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"q" smallint NOT NULL,
	"before" text NOT NULL,
	"after" text NOT NULL,
	CONSTRAINT "key_changes_exam_id_version_shift_q_pk" PRIMARY KEY("exam_id","version","shift","q"),
	CONSTRAINT "key_changes_differs_ck" CHECK ("key_changes"."before" <> "key_changes"."after")
);
--> statement-breakpoint
CREATE TABLE "key_entries" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"shift" smallint NOT NULL,
	"q" smallint NOT NULL,
	"answers" text NOT NULL,
	CONSTRAINT "key_entries_exam_id_version_shift_q_pk" PRIMARY KEY("exam_id","version","shift","q"),
	CONSTRAINT "key_entries_q_ck" CHECK ("key_entries"."q" >= 1),
	CONSTRAINT "key_entries_shift_ck" CHECK ("key_entries"."shift" between 1 and 9),
	CONSTRAINT "key_entries_answers_ck" CHECK ("key_entries"."answers" ~ '^(!|[A-Z]+)$')
);
--> statement-breakpoint
CREATE TABLE "key_versions" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"based_on" integer,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"finalised_at" timestamp with time zone,
	"objection_deadline" timestamp with time zone,
	"shift_count" smallint NOT NULL,
	"question_count" smallint NOT NULL,
	"forced" boolean DEFAULT false NOT NULL,
	CONSTRAINT "key_versions_exam_id_version_pk" PRIMARY KEY("exam_id","version"),
	CONSTRAINT "key_versions_status_ck" CHECK ("key_versions"."status" in ('PROVISIONAL', 'REVISED')),
	CONSTRAINT "key_versions_chain_ck" CHECK (("key_versions"."version" = 1 and "key_versions"."based_on" is null and "key_versions"."status" = 'PROVISIONAL') or ("key_versions"."version" > 1 and "key_versions"."based_on" = "key_versions"."version" - 1)),
	CONSTRAINT "key_versions_reason_ck" CHECK (length(btrim("key_versions"."reason")) > 0),
	CONSTRAINT "key_versions_shape_ck" CHECK ("key_versions"."shift_count" >= 1 and "key_versions"."question_count" >= 1)
);
--> statement-breakpoint
CREATE TABLE "objection_batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" smallint NOT NULL,
	"status" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"filed_against_version" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "objection_batches_status_ck" CHECK ("objection_batches"."status" in ('AWAITING_PAYMENT', 'PAID')),
	CONSTRAINT "objection_batches_amount_ck" CHECK ("objection_batches"."amount_paise" > 0),
	CONSTRAINT "objection_batches_paid_ck" CHECK (("objection_batches"."status" = 'PAID') = ("objection_batches"."paid_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"seq" bigserial NOT NULL,
	"objection_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"shift" smallint NOT NULL,
	"q" smallint NOT NULL,
	"claimed" text NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"fee_paise" integer NOT NULL,
	"filed_against_version" integer NOT NULL,
	"decided_in_version" integer,
	"decided_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "objections_seq_uq" UNIQUE("seq"),
	CONSTRAINT "objections_candidate_question_uq" UNIQUE("exam_id","candidate_id","shift","q"),
	CONSTRAINT "objections_status_ck" CHECK ("objections"."status" in ('AWAITING_PAYMENT', 'FILED', 'UPHELD', 'REJECTED')),
	CONSTRAINT "objections_decided_ck" CHECK (("objections"."status" in ('UPHELD', 'REJECTED')) = ("objections"."decided_in_version" is not null)),
	CONSTRAINT "objections_decided_version_ck" CHECK ("objections"."decided_in_version" is null or "objections"."decided_in_version" >= "objections"."filed_against_version"),
	CONSTRAINT "objections_q_ck" CHECK ("objections"."q" >= 1)
);
--> statement-breakpoint
CREATE TABLE "roll_shift" (
	"exam_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"candidate_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"assignment_version" integer NOT NULL,
	CONSTRAINT "roll_shift_exam_id_roll_no_pk" PRIMARY KEY("exam_id","roll_no")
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
ALTER TABLE "key_changes" ADD CONSTRAINT "key_changes_version_fk" FOREIGN KEY ("exam_id","version") REFERENCES "public"."key_versions"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_entries" ADD CONSTRAINT "key_entries_version_fk" FOREIGN KEY ("exam_id","version") REFERENCES "public"."key_versions"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_versions" ADD CONSTRAINT "key_versions_based_on_fk" FOREIGN KEY ("exam_id","based_on") REFERENCES "public"."key_versions"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "objection_batches" ADD CONSTRAINT "objection_batches_version_fk" FOREIGN KEY ("exam_id","filed_against_version") REFERENCES "public"."key_versions"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_batch_id_objection_batches_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."objection_batches"("batch_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_filed_version_fk" FOREIGN KEY ("exam_id","filed_against_version") REFERENCES "public"."key_versions"("exam_id","version") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "objection_batches_candidate_idx" ON "objection_batches" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "objections_status_idx" ON "objections" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "objections_batch_idx" ON "objections" USING btree ("exam_id","batch_id");--> statement-breakpoint
CREATE INDEX "objections_candidate_idx" ON "objections" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "roll_shift_candidate_idx" ON "roll_shift" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;