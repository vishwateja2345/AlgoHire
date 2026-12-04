CREATE TABLE "deliveries" (
	"exam_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"seq" integer NOT NULL,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"first_due_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_status" integer,
	"last_error" text,
	"delivered_at" timestamp with time zone,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	CONSTRAINT "deliveries_exam_id_dept_id_seq_pk" PRIMARY KEY("exam_id","dept_id","seq"),
	CONSTRAINT "deliveries_state_ck" CHECK ("deliveries"."state" in ('PENDING','DELIVERED','DEAD')),
	CONSTRAINT "deliveries_attempts_ck" CHECK ("deliveries"."attempts" >= 0),
	CONSTRAINT "deliveries_delivered_ck" CHECK ("deliveries"."state" <> 'DELIVERED' or ("deliveries"."attempts" >= 1 and "deliveries"."delivered_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"exam_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"name" text NOT NULL,
	"webhook_url" text,
	"secret" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "departments_exam_id_dept_id_pk" PRIMARY KEY("exam_id","dept_id")
);
--> statement-breakpoint
CREATE TABLE "exams_seen" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"short_name" text,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feed" (
	"exam_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"seq" integer NOT NULL,
	"event_id" text NOT NULL,
	"kind" text NOT NULL,
	"revision" integer NOT NULL,
	"reason" text NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "feed_exam_id_dept_id_seq_pk" PRIMARY KEY("exam_id","dept_id","seq"),
	CONSTRAINT "feed_seq_pos" CHECK ("feed"."seq" >= 1),
	CONSTRAINT "feed_kind_ck" CHECK ("feed"."kind" in ('SELECTION_LIST','SELECTION_REVISION'))
);
--> statement-breakpoint
CREATE TABLE "feed_seq" (
	"exam_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"next" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "feed_seq_exam_id_dept_id_pk" PRIMARY KEY("exam_id","dept_id"),
	CONSTRAINT "feed_seq_next_pos" CHECK ("feed_seq"."next" >= 1)
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"exam_id" text NOT NULL,
	"post_id" text NOT NULL,
	"dept_id" text NOT NULL,
	"title" text NOT NULL,
	"vacancies" integer NOT NULL,
	CONSTRAINT "posts_exam_id_post_id_pk" PRIMARY KEY("exam_id","post_id"),
	CONSTRAINT "posts_vacancies_nonneg" CHECK ("posts"."vacancies" >= 0)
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
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_feed_fk" FOREIGN KEY ("exam_id","dept_id","seq") REFERENCES "public"."feed"("exam_id","dept_id","seq") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posts" ADD CONSTRAINT "posts_department_fk" FOREIGN KEY ("exam_id","dept_id") REFERENCES "public"."departments"("exam_id","dept_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliveries_due_idx" ON "deliveries" USING btree ("exam_id","next_attempt_at") WHERE "deliveries"."state" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "feed_revision_uq" ON "feed" USING btree ("exam_id","dept_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "feed_event_uq" ON "feed" USING btree ("exam_id","dept_id","event_id");--> statement-breakpoint
CREATE INDEX "posts_dept_idx" ON "posts" USING btree ("exam_id","dept_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;