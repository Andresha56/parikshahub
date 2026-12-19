CREATE TABLE "cards" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"app_no" integer,
	"name" text,
	"photo_version" integer DEFAULT 1 NOT NULL,
	"photo_key" text,
	"run_id" uuid,
	"centre_id" integer,
	"centre_name" text,
	"district" integer,
	"shift" integer,
	"seat_no" integer,
	"seat_version" bigint,
	"card_version" integer DEFAULT 0 NOT NULL,
	"gen_seat_version" bigint,
	"gen_photo_version" integer,
	"object_key" text,
	"generated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gen_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"total" integer NOT NULL,
	"chunks" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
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
CREATE INDEX "cards_app_no" ON "cards" USING btree ("app_no");--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at is null;