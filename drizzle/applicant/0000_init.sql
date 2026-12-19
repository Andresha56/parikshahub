CREATE TABLE "applicants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"app_no" serial NOT NULL,
	"idempotency_key" text NOT NULL,
	"name" text NOT NULL,
	"dob" date NOT NULL,
	"phone" text NOT NULL,
	"district_prefs" integer[] NOT NULL,
	"needs_ground_floor" boolean DEFAULT false NOT NULL,
	"needs_scribe" boolean DEFAULT false NOT NULL,
	"fee_waiver" boolean DEFAULT false NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"fee_status" text NOT NULL,
	CONSTRAINT "applicants_app_no_unique" UNIQUE("app_no"),
	CONSTRAINT "applicants_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"consumed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"version" integer NOT NULL,
	"data" jsonb NOT NULL,
	"trace_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at is null;