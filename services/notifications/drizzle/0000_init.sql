CREATE TABLE "alerts" (
	"id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"service" text NOT NULL,
	"subject" text NOT NULL,
	"message" text NOT NULL,
	"ref" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"acked_by" text,
	"acked_at" timestamp with time zone,
	"sms_notification_id" uuid,
	CONSTRAINT "alerts_severity_ck" CHECK ("alerts"."severity" in ('info','warning','critical')),
	CONSTRAINT "alerts_ack_ck" CHECK (("alerts"."acked_by" is null) = ("alerts"."acked_at" is null))
);
--> statement-breakpoint
CREATE TABLE "campaign_targets" (
	"campaign_id" uuid NOT NULL,
	"candidate_id" text NOT NULL,
	"exam_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"sort_key" text NOT NULL,
	"rank" integer NOT NULL,
	"score_x100" integer NOT NULL,
	"selected" boolean NOT NULL,
	"prev_rank" integer,
	"prev_score_x100" integer,
	"prev_selected" boolean,
	"changed" boolean DEFAULT false NOT NULL,
	"planned" boolean DEFAULT false NOT NULL,
	CONSTRAINT "campaign_targets_campaign_id_candidate_id_pk" PRIMARY KEY("campaign_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"kind" text,
	"state" text DEFAULT 'COLLECTING' NOT NULL,
	"window_seconds" integer DEFAULT 1800 NOT NULL,
	"sms_rate_per_sec" integer DEFAULT 100 NOT NULL,
	"wa_rate_per_sec" integer DEFAULT 500 NOT NULL,
	"sms_receipt_timeout_sec" integer,
	"wa_receipt_timeout_sec" integer,
	"expected_rows" integer,
	"rows_seen" integer DEFAULT 0 NOT NULL,
	"published_at" timestamp with time zone,
	"plan" jsonb,
	"sms_cutoff" text,
	"planned_at" timestamp with time zone,
	"planning_done_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"completion_emitted_at" timestamp with time zone,
	"withdrawn_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "campaigns_state_ck" CHECK ("campaigns"."state" in ('COLLECTING','ACTIVE','COMPLETE','WITHDRAWN')),
	CONSTRAINT "campaigns_kind_ck" CHECK ("campaigns"."kind" is null or "campaigns"."kind" in ('RESULT','RESULT_REVISED')),
	CONSTRAINT "campaigns_window_ck" CHECK ("campaigns"."window_seconds" > 0 and "campaigns"."sms_rate_per_sec" > 0 and "campaigns"."wa_rate_per_sec" > 0),
	CONSTRAINT "campaigns_published_ck" CHECK ("campaigns"."state" not in ('ACTIVE','COMPLETE') or "campaigns"."published_at" is not null),
	CONSTRAINT "campaigns_completed_ck" CHECK ("campaigns"."state" <> 'COMPLETE' or "campaigns"."completed_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "card_versions" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"latest_version" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "card_versions_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"roll_no" text NOT NULL,
	"name" text NOT NULL,
	"phone" text NOT NULL,
	"email" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_exam_id_candidate_id_pk" PRIMARY KEY("exam_id","candidate_id")
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"notification_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"exam_id" text NOT NULL,
	"campaign_id" uuid,
	"state" text NOT NULL,
	"vendor_msg_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"rejections" integer DEFAULT 0 NOT NULL,
	"fallback" boolean DEFAULT false NOT NULL,
	"reserved_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"receipt_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"detail" text,
	CONSTRAINT "deliveries_notification_channel_pk" PRIMARY KEY("notification_id","channel"),
	CONSTRAINT "deliveries_channel_ck" CHECK ("deliveries"."channel" in ('SMS','WHATSAPP','INAPP')),
	CONSTRAINT "deliveries_state_ck" CHECK ("deliveries"."state" in ('RESERVED','SENT','UNKNOWN','REJECTED','DELIVERED','FAILED','NO_RECEIPT')),
	CONSTRAINT "deliveries_inapp_ck" CHECK ("deliveries"."channel" <> 'INAPP' or ("deliveries"."state" = 'DELIVERED' and "deliveries"."vendor_msg_id" is null)),
	CONSTRAINT "deliveries_rejected_ck" CHECK ("deliveries"."state" <> 'REJECTED' or "deliveries"."vendor_msg_id" is null),
	CONSTRAINT "deliveries_sent_ck" CHECK ("deliveries"."state" <> 'SENT' or ("deliveries"."vendor_msg_id" is not null and "deliveries"."sent_at" is not null)),
	CONSTRAINT "deliveries_delivered_ck" CHECK ("deliveries"."state" <> 'DELIVERED' or "deliveries"."receipt_at" is not null),
	CONSTRAINT "deliveries_receipt_ck" CHECK ("deliveries"."receipt_at" is null or "deliveries"."state" in ('DELIVERED','FAILED')),
	CONSTRAINT "deliveries_closed_ck" CHECK ("deliveries"."closed_at" is null or "deliveries"."state" in ('NO_RECEIPT','FAILED','DELIVERED'))
);
--> statement-breakpoint
CREATE TABLE "exam_settings" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"notify_card_ready" boolean DEFAULT false NOT NULL,
	"sms_receipt_timeout_sec" integer,
	"wa_receipt_timeout_sec" integer,
	"on_call_phone" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "exams" (
	"exam_id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"short_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"campaign_id" uuid,
	"planned_channel" text NOT NULL,
	"priority" smallint DEFAULT 1 NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"reached_at" timestamp with time zone,
	"reached_channel" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_kind_ck" CHECK ("notifications"."kind" in ('RESULT','RESULT_REVISED','CARD_REISSUED','CARD_READY','REFUND_ISSUED','OPS_ALERT')),
	CONSTRAINT "notifications_state_ck" CHECK ("notifications"."state" in ('PENDING','REACHED','SUPPRESSED')),
	CONSTRAINT "notifications_channel_ck" CHECK ("notifications"."planned_channel" in ('SMS','WHATSAPP')),
	CONSTRAINT "notifications_priority_ck" CHECK ("notifications"."priority" between 0 and 9),
	CONSTRAINT "notifications_reached_ck" CHECK ("notifications"."state" <> 'REACHED' or ("notifications"."reached_at" is not null and "notifications"."reached_channel" is not null)),
	CONSTRAINT "notifications_candidate_ck" CHECK ("notifications"."candidate_id" is not null or "notifications"."kind" = 'OPS_ALERT')
);
--> statement-breakpoint
CREATE TABLE "result_pages" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"page" integer NOT NULL,
	"rows" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_pages_exam_id_revision_page_pk" PRIMARY KEY("exam_id","revision","page")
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
ALTER TABLE "campaign_targets" ADD CONSTRAINT "campaign_targets_campaign_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_notification_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_campaign_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_exam_created_idx" ON "alerts" USING btree ("exam_id","created_at");--> statement-breakpoint
CREATE INDEX "alerts_open_idx" ON "alerts" USING btree ("exam_id","created_at") WHERE "alerts"."acked_by" is null;--> statement-breakpoint
CREATE INDEX "campaign_targets_unplanned_idx" ON "campaign_targets" USING btree ("campaign_id","sort_key") WHERE not "campaign_targets"."planned";--> statement-breakpoint
CREATE UNIQUE INDEX "campaigns_exam_revision_uq" ON "campaigns" USING btree ("exam_id","revision");--> statement-breakpoint
CREATE INDEX "campaigns_open_idx" ON "campaigns" USING btree ("exam_id") WHERE "campaigns"."state" = 'ACTIVE';--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_vendor_msg_uq" ON "deliveries" USING btree ("channel","vendor_msg_id") WHERE "deliveries"."vendor_msg_id" is not null;--> statement-breakpoint
CREATE INDEX "deliveries_open_idx" ON "deliveries" USING btree ("exam_id","state") WHERE "deliveries"."state" in ('RESERVED','SENT','UNKNOWN');--> statement-breakpoint
CREATE INDEX "deliveries_sms_sent_idx" ON "deliveries" USING btree ("sent_at") WHERE "deliveries"."channel" = 'SMS' and "deliveries"."sent_at" is not null;--> statement-breakpoint
CREATE INDEX "deliveries_campaign_idx" ON "deliveries" USING btree ("campaign_id","channel","state");--> statement-breakpoint
CREATE INDEX "deliveries_fallback_idx" ON "deliveries" USING btree ("campaign_id") WHERE "deliveries"."fallback";--> statement-breakpoint
CREATE INDEX "deliveries_failed_idx" ON "deliveries" USING btree ("exam_id") WHERE "deliveries"."state" in ('NO_RECEIPT','FAILED') and "deliveries"."channel" <> 'INAPP';--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_dedupe_key_uq" ON "notifications" USING btree ("dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_campaign_candidate_uq" ON "notifications" USING btree ("campaign_id","candidate_id") WHERE "notifications"."campaign_id" is not null;--> statement-breakpoint
CREATE INDEX "notifications_unreached_idx" ON "notifications" USING btree ("campaign_id") WHERE "notifications"."state" = 'PENDING' and "notifications"."campaign_id" is not null;--> statement-breakpoint
CREATE INDEX "notifications_candidate_idx" ON "notifications" USING btree ("exam_id","candidate_id","created_at");--> statement-breakpoint
CREATE INDEX "notifications_kind_idx" ON "notifications" USING btree ("exam_id","kind","state");--> statement-breakpoint
CREATE INDEX "notifications_campaign_channel_idx" ON "notifications" USING btree ("campaign_id","planned_channel");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;