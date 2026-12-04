CREATE TABLE "alert_throttle" (
	"exam_id" text NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_throttle_exam_id_kind_pk" PRIMARY KEY("exam_id","kind")
);
--> statement-breakpoint
CREATE TABLE "candidates" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"dob" text DEFAULT '' NOT NULL,
	"photo_key" text,
	"photo_sha256" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"completed" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "candidates_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "candidates_status_chk" CHECK ("candidates"."status" in ('ACTIVE','WITHDRAWN')),
	CONSTRAINT "candidates_photo_version_chk" CHECK ("candidates"."photo_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "card_runs" (
	"run_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"kind" text DEFAULT 'RELEASE' NOT NULL,
	"healed_run_id" text,
	"requested_by" text,
	"state" text DEFAULT 'PLANNING' NOT NULL,
	"total" integer DEFAULT 0 NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"cancelled" integer DEFAULT 0 NOT NULL,
	"plan_cursor" text,
	"next_ordinal" integer DEFAULT 1 NOT NULL,
	"plan_heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"max_issued_ordinal" integer DEFAULT 0 NOT NULL,
	"progress_at" timestamp with time zone,
	"rate_at" timestamp with time zone,
	"rate_done" integer DEFAULT 0 NOT NULL,
	"rate_ewma" double precision DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "card_runs_state_chk" CHECK ("card_runs"."state" in ('PLANNING','RUNNING','COMPLETED')),
	CONSTRAINT "card_runs_kind_chk" CHECK ("card_runs"."kind" in ('RELEASE','HEAL')),
	CONSTRAINT "card_runs_counters_chk" CHECK ("card_runs"."done" >= 0 and "card_runs"."failed" >= 0 and "card_runs"."cancelled" >= 0 and "card_runs"."done" + "card_runs"."failed" + "card_runs"."cancelled" <= "card_runs"."total")
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"version" integer NOT NULL,
	"token" text NOT NULL,
	"status" text NOT NULL,
	"object_key" text NOT NULL,
	"run_id" text,
	"ordinal" integer,
	"roll_no" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground" boolean DEFAULT false NOT NULL,
	"scribe" boolean DEFAULT false NOT NULL,
	"assignment_version" integer NOT NULL,
	"photo_key" text NOT NULL,
	"photo_sha256" text,
	"photo_version" integer NOT NULL,
	"urgent" boolean DEFAULT false NOT NULL,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempted_at" timestamp with time zone,
	"fail_count" integer DEFAULT 0 NOT NULL,
	"first_failed_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"last_error" text,
	"issue_stamp" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"issued_at" timestamp with time zone,
	"size_bytes" integer,
	"invalidated_at" timestamp with time zone,
	"reason" text,
	CONSTRAINT "cards_exam_id_candidate_id_version_pk" PRIMARY KEY("exam_id","candidate_id","version"),
	CONSTRAINT "cards_exam_token_uq" UNIQUE("exam_id","token"),
	CONSTRAINT "cards_status_chk" CHECK ("cards"."status" in ('QUEUED','ISSUED','SUPERSEDED','WITHDRAWN')),
	CONSTRAINT "cards_version_chk" CHECK ("cards"."version" >= 1 and "cards"."version" <= 65535),
	CONSTRAINT "cards_issued_has_time_chk" CHECK ("cards"."status" <> 'ISSUED' or "cards"."issued_at" is not null),
	CONSTRAINT "cards_invalid_has_time_chk" CHECK ("cards"."status" not in ('SUPERSEDED','WITHDRAWN') or ("cards"."invalidated_at" is not null and "cards"."reason" is not null)),
	CONSTRAINT "cards_queued_not_issued_chk" CHECK ("cards"."status" <> 'QUEUED' or "cards"."issued_at" is null)
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"exam_id" text NOT NULL,
	"centre_id" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	"address" text NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"event_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "centres_exam_id_centre_id_pk" PRIMARY KEY("exam_id","centre_id"),
	CONSTRAINT "centres_status_chk" CHECK ("centres"."status" in ('ACTIVE','CANCELLED'))
);
--> statement-breakpoint
CREATE TABLE "exam_config" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_name" text NOT NULL,
	"year" integer NOT NULL,
	"shifts" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"centre_id" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"ground" boolean DEFAULT false NOT NULL,
	"scribe" boolean DEFAULT false NOT NULL,
	"assignment_version" integer NOT NULL,
	"released" boolean DEFAULT false NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seats_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id"),
	CONSTRAINT "seats_version_chk" CHECK ("seats"."assignment_version" >= 0)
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
CREATE INDEX "candidates_roll_idx" ON "candidates" USING btree ("exam_id","roll_no");--> statement-breakpoint
CREATE INDEX "card_runs_exam_idx" ON "card_runs" USING btree ("exam_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "card_runs_one_planning_per_exam" ON "card_runs" USING btree ("exam_id") WHERE "card_runs"."state" = 'PLANNING';--> statement-breakpoint
CREATE INDEX "card_runs_open_idx" ON "card_runs" USING btree ("state") WHERE "card_runs"."state" <> 'COMPLETED';--> statement-breakpoint
CREATE UNIQUE INDEX "cards_one_live_per_candidate" ON "cards" USING btree ("exam_id","candidate_id") WHERE "cards"."status" in ('QUEUED','ISSUED');--> statement-breakpoint
CREATE INDEX "cards_stale_queued_idx" ON "cards" USING btree ("enqueued_at") WHERE "cards"."status" = 'QUEUED' and "cards"."failed_at" is null;--> statement-breakpoint
CREATE INDEX "cards_queued_urgent_idx" ON "cards" USING btree ("enqueued_at") WHERE "cards"."status" = 'QUEUED' and "cards"."failed_at" is null and "cards"."urgent";--> statement-breakpoint
CREATE INDEX "cards_queued_run_ordinal_idx" ON "cards" USING btree ("run_id","ordinal") WHERE "cards"."status" = 'QUEUED' and "cards"."failed_at" is null;--> statement-breakpoint
CREATE INDEX "cards_run_ordinal_idx" ON "cards" USING btree ("run_id","ordinal");--> statement-breakpoint
CREATE INDEX "cards_exam_status_idx" ON "cards" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "cards_live_centre_idx" ON "cards" USING btree ("exam_id","centre_id") WHERE "cards"."status" in ('QUEUED','ISSUED');--> statement-breakpoint
CREATE INDEX "seats_centre_idx" ON "seats" USING btree ("exam_id","centre_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;