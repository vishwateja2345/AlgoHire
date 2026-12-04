CREATE TABLE "applicants" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"district_prefs" text[] DEFAULT '{}'::text[] NOT NULL,
	"needs_ground" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"seat_version" integer DEFAULT 0 NOT NULL,
	"received_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdraw_reason" text,
	CONSTRAINT "applicants_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "applicants_status_ck" CHECK ("applicants"."status" in ('ACTIVE', 'WITHDRAWN'))
);
--> statement-breakpoint
CREATE TABLE "assignments" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_no" integer NOT NULL,
	"ground" boolean NOT NULL,
	"scribe" boolean NOT NULL,
	"needs_ground" boolean DEFAULT false NOT NULL,
	"fallback" boolean DEFAULT false NOT NULL,
	"assignment_version" integer NOT NULL,
	"run_id" text NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assignments_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "assignments_seat_uq" UNIQUE("exam_id","centre_id","shift","seat_no"),
	CONSTRAINT "assignments_seat_ck" CHECK ("assignments"."seat_no" >= 1 and "assignments"."assignment_version" >= 1),
	CONSTRAINT "assignments_need_ground_ck" CHECK (not "assignments"."needs_ground" or "assignments"."ground")
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"address" text DEFAULT '' NOT NULL,
	"seats_per_shift" integer NOT NULL,
	"ground_seats" integer DEFAULT 0 NOT NULL,
	"scribe_slots" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"cancel_reason" text,
	"cancel_operation_id" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "centres_exam_id_centre_id_pk" PRIMARY KEY("exam_id","centre_id"),
	CONSTRAINT "centres_status_ck" CHECK ("centres"."status" in ('ACTIVE', 'CANCELLED')),
	CONSTRAINT "centres_seats_ck" CHECK ("centres"."seats_per_shift" >= 0 and "centres"."ground_seats" between 0 and "centres"."seats_per_shift" and "centres"."scribe_slots" between 0 and "centres"."seats_per_shift"),
	CONSTRAINT "centres_cancelled_empty_ck" CHECK ("centres"."status" = 'ACTIVE' or "centres"."seats_per_shift" = 0)
);
--> statement-breakpoint
CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"shifts" jsonb NOT NULL,
	"shift_ids" smallint[] NOT NULL,
	"seed" text DEFAULT 'ssrb' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_inputs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"snapshot" "bytea" NOT NULL,
	"bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"kind" text NOT NULL,
	"seed" text NOT NULL,
	"replace" boolean DEFAULT false NOT NULL,
	"state" text DEFAULT 'QUEUED' NOT NULL,
	"outcome" text,
	"centre_id" text,
	"reason" text,
	"requested_by" text,
	"input_digest" text,
	"output_digest" text,
	"stats" jsonb,
	"error" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"duration_ms" integer,
	"touched_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runs_kind_ck" CHECK ("runs"."kind" in ('FULL', 'TOPUP', 'CANCEL_MOVE')),
	CONSTRAINT "runs_state_ck" CHECK ("runs"."state" in ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED')),
	CONSTRAINT "runs_outcome_ck" CHECK ("runs"."outcome" is null or "runs"."outcome" in ('APPLIED', 'UNCHANGED', 'REJECTED'))
);
--> statement-breakpoint
CREATE TABLE "slots" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" smallint NOT NULL,
	"capacity" integer NOT NULL,
	"ground_capacity" integer NOT NULL,
	"scribe_capacity" integer NOT NULL,
	"assigned" integer DEFAULT 0 NOT NULL,
	"ground_assigned" integer DEFAULT 0 NOT NULL,
	"scribe_assigned" integer DEFAULT 0 NOT NULL,
	"cancelled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "slots_exam_id_centre_id_shift_pk" PRIMARY KEY("exam_id","centre_id","shift"),
	CONSTRAINT "slots_capacity_ck" CHECK ("slots"."capacity" >= 0 and "slots"."ground_capacity" between 0 and "slots"."capacity" and "slots"."scribe_capacity" between 0 and "slots"."capacity"),
	CONSTRAINT "slots_assigned_le_capacity_ck" CHECK ("slots"."assigned" between 0 and "slots"."capacity"),
	CONSTRAINT "slots_ground_assigned_ck" CHECK ("slots"."ground_assigned" between 0 and "slots"."ground_capacity" and "slots"."ground_assigned" <= "slots"."assigned"),
	CONSTRAINT "slots_scribe_assigned_ck" CHECK ("slots"."scribe_assigned" between 0 and "slots"."scribe_capacity" and "slots"."scribe_assigned" <= "slots"."assigned"),
	CONSTRAINT "slots_cancelled_empty_ck" CHECK (not "slots"."cancelled" or "slots"."capacity" = 0)
);
--> statement-breakpoint
CREATE TABLE "unallocated" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"reason" text NOT NULL,
	"run_id" text NOT NULL,
	"since" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "unallocated_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "unallocated_reason_ck" CHECK ("unallocated"."reason" in ('CAPACITY', 'NO_ACCESSIBLE_SEAT'))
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
ALTER TABLE "slots" ADD CONSTRAINT "slots_centre_fk" FOREIGN KEY ("exam_id","centre_id") REFERENCES "public"."centres"("exam_id","centre_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "applicants_status_idx" ON "applicants" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "applicants_roll_idx" ON "applicants" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "assignments_run_idx" ON "assignments" USING btree ("exam_id","run_id");--> statement-breakpoint
CREATE INDEX "centres_district_idx" ON "centres" USING btree ("exam_id","district");--> statement-breakpoint
CREATE INDEX "runs_exam_idx" ON "runs" USING btree ("exam_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_cancel_once_uq" ON "runs" USING btree ("exam_id","centre_id") WHERE "runs"."kind" = 'CANCEL_MOVE';--> statement-breakpoint
CREATE INDEX "runs_open_idx" ON "runs" USING btree ("touched_at") WHERE "runs"."state" in ('QUEUED', 'RUNNING');--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;