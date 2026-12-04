CREATE SEQUENCE "public"."attendance_arrival_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
CREATE TABLE "attendance" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"status" text NOT NULL,
	"prev_status" text,
	"recorded_at" timestamp with time zone NOT NULL,
	"arrival_seq" bigint NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"source" text DEFAULT 'DEVICE' NOT NULL,
	CONSTRAINT "attendance_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "attendance_roll_uq" UNIQUE("exam_id","roll_no"),
	CONSTRAINT "attendance_status_chk" CHECK ("attendance"."status" in ('PRESENT','ABSENT')),
	CONSTRAINT "attendance_source_chk" CHECK ("attendance"."source" in ('DEVICE','MANUAL'))
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"exam_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"expected" integer NOT NULL,
	"state" text DEFAULT 'OPEN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "batches_exam_id_hub_id_batch_id_pk" PRIMARY KEY("exam_id","hub_id","batch_id"),
	CONSTRAINT "batches_state_chk" CHECK ("batches"."state" in ('OPEN','COMPLETE')),
	CONSTRAINT "batches_expected_chk" CHECK ("batches"."expected" >= 0),
	CONSTRAINT "batches_completed_chk" CHECK (("batches"."state" = 'COMPLETE') = ("batches"."completed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"questions_per_shift" integer DEFAULT 150 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "exams_questions_chk" CHECK ("exams"."questions_per_shift" > 0)
);
--> statement-breakpoint
CREATE TABLE "review_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"exam_id" text NOT NULL,
	"kind" text NOT NULL,
	"sheet_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"state" text DEFAULT 'OPEN' NOT NULL,
	"claimed_by" text,
	"claim_expires_at" timestamp with time zone,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolution" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" text,
	CONSTRAINT "review_items_kind_chk" CHECK ("review_items"."kind" in ('UNREADABLE','CORRUPT','ABSENT_CONFLICT','CONFLICTING_UPLOAD','NOT_ALLOCATED')),
	CONSTRAINT "review_items_state_chk" CHECK ("review_items"."state" in ('OPEN','CLAIMED','RESOLVED')),
	CONSTRAINT "review_items_resolved_chk" CHECK (("review_items"."state" = 'RESOLVED') = ("review_items"."resolved_at" is not null and "review_items"."resolution" is not null)),
	CONSTRAINT "review_items_claim_chk" CHECK ("review_items"."state" <> 'CLAIMED' or ("review_items"."claimed_by" is not null and "review_items"."claim_expires_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "roll_map" (
	"exam_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"candidate_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"assignment_version" integer DEFAULT 0 NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"release_seat" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roll_map_exam_id_roll_no_pk" PRIMARY KEY("exam_id","roll_no"),
	CONSTRAINT "roll_map_shift_chk" CHECK ("roll_map"."shift" between 1 and 9)
);
--> statement-breakpoint
CREATE TABLE "sheet_images" (
	"exam_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"image_sha256" text NOT NULL,
	"image_key" text NOT NULL,
	"role" text NOT NULL,
	"size" integer NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"upload_id" uuid,
	"working_since" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheet_images_exam_id_roll_no_image_sha256_pk" PRIMARY KEY("exam_id","roll_no","image_sha256"),
	CONSTRAINT "sheet_images_role_chk" CHECK ("sheet_images"."role" in ('WORKING','SECOND','SUPERSEDED','REJECTED')),
	CONSTRAINT "sheet_images_working_chk" CHECK ("sheet_images"."role" <> 'WORKING' or "sheet_images"."working_since" is not null)
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"exam_id" text NOT NULL,
	"sheet_id" uuid NOT NULL,
	"roll_no" text NOT NULL,
	"candidate_id" text,
	"shift" integer,
	"allocated_shift" integer,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"status" text DEFAULT 'RECEIVED' NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"responses" text,
	"read_by" text,
	"review_id" uuid,
	"confidence" real,
	"reason" text,
	"voided" boolean DEFAULT false NOT NULL,
	"void_reason" text,
	"rev" integer DEFAULT 0 NOT NULL,
	"flag_announced" boolean DEFAULT false NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheets_exam_id_sheet_id_pk" PRIMARY KEY("exam_id","sheet_id"),
	CONSTRAINT "sheets_roll_uq" UNIQUE("exam_id","roll_no"),
	CONSTRAINT "sheets_status_chk" CHECK ("sheets"."status" in ('RECEIVED','READ','UNREADABLE','CORRUPT')),
	CONSTRAINT "sheets_read_by_chk" CHECK ("sheets"."read_by" is null or "sheets"."read_by" in ('OMR','HUMAN')),
	CONSTRAINT "sheets_read_complete_chk" CHECK ("sheets"."status" <> 'READ' or ("sheets"."responses" is not null and "sheets"."read_by" is not null and "sheets"."shift" is not null)),
	CONSTRAINT "sheets_void_reason_chk" CHECK (not "sheets"."voided" or "sheets"."void_reason" is not null),
	CONSTRAINT "sheets_shift_chk" CHECK ("sheets"."shift" is null or "sheets"."shift" between 1 and 9),
	CONSTRAINT "sheets_sha_chk" CHECK ("sheets"."image_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "uploads" (
	"upload_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"sha256" text NOT NULL,
	"size" integer NOT NULL,
	"state" text DEFAULT 'OPEN' NOT NULL,
	"outcome" text,
	"reposts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "uploads_session_uq" UNIQUE("exam_id","hub_id","batch_id","roll_no","sha256"),
	CONSTRAINT "uploads_state_chk" CHECK ("uploads"."state" in ('OPEN','COMPLETE','ABORTED')),
	CONSTRAINT "uploads_outcome_chk" CHECK ("uploads"."outcome" is null or "uploads"."outcome" in ('STORED','REPLACED','DUPLICATE','CONFLICT')),
	CONSTRAINT "uploads_complete_outcome_chk" CHECK (("uploads"."state" = 'COMPLETE') = ("uploads"."outcome" is not null)),
	CONSTRAINT "uploads_size_chk" CHECK ("uploads"."size" > 0 and "uploads"."size" <= 8388608),
	CONSTRAINT "uploads_sha_chk" CHECK ("uploads"."sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "uploads_log" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"upload_id" uuid NOT NULL,
	"exam_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"batch_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"sha256" text NOT NULL,
	"outcome" text NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uploads_log_upload_uq" UNIQUE("upload_id")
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
ALTER TABLE "review_items" ADD CONSTRAINT "review_items_sheet_fk" FOREIGN KEY ("exam_id","sheet_id") REFERENCES "public"."sheets"("exam_id","sheet_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sheet_images" ADD CONSTRAINT "sheet_images_sheet_fk" FOREIGN KEY ("exam_id","roll_no") REFERENCES "public"."sheets"("exam_id","roll_no") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_batch_fk" FOREIGN KEY ("exam_id","hub_id","batch_id") REFERENCES "public"."batches"("exam_id","hub_id","batch_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "uploads_log" ADD CONSTRAINT "uploads_log_upload_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."uploads"("upload_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_status_idx" ON "attendance" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "attendance_centre_idx" ON "attendance" USING btree ("exam_id","centre_id");--> statement-breakpoint
CREATE UNIQUE INDEX "review_items_open_uq" ON "review_items" USING btree ("exam_id","sheet_id","kind") WHERE "review_items"."state" <> 'RESOLVED';--> statement-breakpoint
CREATE INDEX "review_items_queue_idx" ON "review_items" USING btree ("exam_id","state","kind","seq");--> statement-breakpoint
CREATE INDEX "review_items_seq_idx" ON "review_items" USING btree ("exam_id","seq");--> statement-breakpoint
CREATE INDEX "review_items_sheet_idx" ON "review_items" USING btree ("exam_id","sheet_id");--> statement-breakpoint
CREATE INDEX "roll_map_candidate_idx" ON "roll_map" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "roll_map_centre_idx" ON "roll_map" USING btree ("exam_id","centre_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sheet_images_one_working_uq" ON "sheet_images" USING btree ("exam_id","roll_no") WHERE "sheet_images"."role" = 'WORKING';--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "sheets_candidate_idx" ON "sheets" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "sheets_batch_idx" ON "sheets" USING btree ("exam_id","hub_id","batch_id");--> statement-breakpoint
CREATE INDEX "uploads_roll_idx" ON "uploads" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "uploads_batch_state_idx" ON "uploads" USING btree ("exam_id","hub_id","batch_id","state");--> statement-breakpoint
CREATE INDEX "uploads_log_roll_idx" ON "uploads_log" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;