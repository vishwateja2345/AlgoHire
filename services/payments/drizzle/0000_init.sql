CREATE TABLE "fee_policy" (
	"exam_id" text NOT NULL,
	"version" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"objection_fee_paise" integer NOT NULL,
	"waiver_categories" text[] NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "fee_policy_exam_id_version_pk" PRIMARY KEY("exam_id","version"),
	CONSTRAINT "fee_policy_values_ck" CHECK ("fee_policy"."version" >= 1 and "fee_policy"."amount_paise" >= 0 and "fee_policy"."objection_fee_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "gateway_callbacks" (
	"event_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"type" text NOT NULL,
	"order_id" text,
	"receipt" text,
	"amount_paise" integer,
	"intent_id" uuid,
	"refund_ref" text,
	"occurred_at" text,
	"received_at" timestamp with time zone NOT NULL,
	"deliveries" integer DEFAULT 1 NOT NULL,
	"last_delivered_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	"next_verify_at" timestamp with time zone,
	"verify_attempts" integer DEFAULT 0 NOT NULL,
	"payload" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"purpose" text NOT NULL,
	"ref_id" text DEFAULT '' NOT NULL,
	"obligation_id" uuid NOT NULL,
	"attempt" integer NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"order_id" text,
	"checkout_url" text,
	"gateway_status" text,
	"captured_amount_paise" integer,
	"gateway_ref" text,
	"fail_reason" text,
	"dispute_detail" text,
	"verify_attempts" integer DEFAULT 0 NOT NULL,
	"next_verify_at" timestamp with time zone,
	"last_verified_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"captured_at" timestamp with time zone,
	CONSTRAINT "intents_attempt_uq" UNIQUE("obligation_id","attempt"),
	CONSTRAINT "intents_status_ck" CHECK ("intents"."status" in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED','FAILED','EXPIRED','DUPLICATE')),
	CONSTRAINT "intents_purpose_ck" CHECK ("intents"."purpose" in ('EXAM_FEE','OBJECTION_FEE')),
	CONSTRAINT "intents_amount_ck" CHECK ("intents"."amount_paise" >= 0 and ("intents"."captured_amount_paise" is null or "intents"."captured_amount_paise" >= 0)),
	CONSTRAINT "intents_captured_amount_ck" CHECK ("intents"."status" <> 'CAPTURED' or "intents"."captured_amount_paise" = "intents"."amount_paise"),
	CONSTRAINT "intents_waived_ck" CHECK ("intents"."status" <> 'WAIVED' or "intents"."order_id" is null)
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"intent_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"ref" text NOT NULL,
	"purpose" text NOT NULL,
	"ref_id" text DEFAULT '' NOT NULL,
	"reason" text,
	"gateway_ref" text,
	"event_id" uuid,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ledger_entries_ref_unique" UNIQUE("ref"),
	CONSTRAINT "ledger_kind_ck" CHECK ("ledger_entries"."kind" in ('CHARGE','REFUND','WAIVER')),
	CONSTRAINT "ledger_sign_ck" CHECK (("ledger_entries"."kind" = 'CHARGE' and "ledger_entries"."amount_paise" > 0) or ("ledger_entries"."kind" = 'REFUND' and "ledger_entries"."amount_paise" < 0) or ("ledger_entries"."kind" = 'WAIVER' and "ledger_entries"."amount_paise" = 0))
);
--> statement-breakpoint
CREATE TABLE "obligations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"purpose" text NOT NULL,
	"ref_id" text DEFAULT '' NOT NULL,
	"amount_paise" integer NOT NULL,
	"policy_version" integer,
	"roll_no" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "obligations_slot_uq" UNIQUE("exam_id","candidate_id","purpose","ref_id"),
	CONSTRAINT "obligations_purpose_ck" CHECK ("obligations"."purpose" in ('EXAM_FEE','OBJECTION_FEE')),
	CONSTRAINT "obligations_ref_ck" CHECK (("obligations"."purpose" = 'EXAM_FEE' and "obligations"."ref_id" = '') or ("obligations"."purpose" = 'OBJECTION_FEE' and "obligations"."ref_id" <> '')),
	CONSTRAINT "obligations_amount_ck" CHECK ("obligations"."amount_paise" >= 0)
);
--> statement-breakpoint
CREATE TABLE "refund_requests" (
	"refund_ref" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"candidate_id" text NOT NULL,
	"reason" text NOT NULL,
	"purpose" text NOT NULL,
	"ref_id" text DEFAULT '' NOT NULL,
	"objection_id" text,
	"key_version" integer,
	"intent_id" uuid,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_refund_id" text,
	"gateway_status" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"last_error" text,
	"requested_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "refund_amount_ck" CHECK ("refund_requests"."amount_paise" > 0),
	CONSTRAINT "refund_status_ck" CHECK ("refund_requests"."status" in ('PENDING','PROCESSED','REJECTED')),
	CONSTRAINT "refund_reason_ck" CHECK ("refund_requests"."reason" in ('OBJECTION_UPHELD','DUPLICATE_CHARGE'))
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
ALTER TABLE "intents" ADD CONSTRAINT "intents_obligation_id_obligations_id_fk" FOREIGN KEY ("obligation_id") REFERENCES "public"."obligations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_intent_id_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refund_requests" ADD CONSTRAINT "refund_requests_intent_id_intents_id_fk" FOREIGN KEY ("intent_id") REFERENCES "public"."intents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gateway_callbacks_intent_idx" ON "gateway_callbacks" USING btree ("intent_id");--> statement-breakpoint
CREATE INDEX "gateway_callbacks_order_idx" ON "gateway_callbacks" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "gateway_callbacks_exam_idx" ON "gateway_callbacks" USING btree ("exam_id","type");--> statement-breakpoint
CREATE INDEX "gateway_callbacks_open_idx" ON "gateway_callbacks" USING btree ("exam_id","next_verify_at") WHERE "gateway_callbacks"."resolved_at" is null and "gateway_callbacks"."type" = 'payment.captured';--> statement-breakpoint
CREATE UNIQUE INDEX "intents_one_live_per_slot" ON "intents" USING btree ("exam_id","candidate_id","purpose","ref_id") WHERE "intents"."status" in ('CREATED','PENDING','CAPTURED','WAIVED','DISPUTED');--> statement-breakpoint
CREATE UNIQUE INDEX "intents_order_uq" ON "intents" USING btree ("order_id") WHERE "intents"."order_id" is not null;--> statement-breakpoint
CREATE INDEX "intents_candidate_idx" ON "intents" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "intents_due_idx" ON "intents" USING btree ("exam_id","next_verify_at") WHERE "intents"."status" in ('CREATED','PENDING');--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_seq_uq" ON "ledger_entries" USING btree ("seq");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_event_uq" ON "ledger_entries" USING btree ("event_id") WHERE "ledger_entries"."event_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_candidate_idx" ON "ledger_entries" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "ledger_intent_idx" ON "ledger_entries" USING btree ("intent_id");--> statement-breakpoint
CREATE INDEX "refund_requests_due_idx" ON "refund_requests" USING btree ("exam_id","next_attempt_at") WHERE "refund_requests"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "refund_requests_candidate_idx" ON "refund_requests" USING btree ("exam_id","candidate_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."published_at" is null;