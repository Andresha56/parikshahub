CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"app_no" integer,
	"dob" text,
	"shift" integer,
	CONSTRAINT "candidates_app_no_unique" UNIQUE("app_no")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"consumed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"entries" jsonb NOT NULL,
	"reason" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "key_version" UNIQUE("shift","version")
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
CREATE TABLE "results" (
	"revision" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"app_no" integer NOT NULL,
	"shift" integer NOT NULL,
	"sheet_id" text NOT NULL,
	"key_id" integer NOT NULL,
	"raw" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"rank" integer NOT NULL,
	CONSTRAINT "results_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"open" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"final" boolean NOT NULL,
	"key_ids" jsonb NOT NULL,
	"stats" jsonb NOT NULL,
	"candidates" integer NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"app_no" integer NOT NULL,
	"shift" integer NOT NULL,
	"answers" text NOT NULL,
	"object_key" text NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"flag" text,
	"key_id" integer,
	"raw" double precision,
	"correct" integer,
	"wrong" integer,
	"blank" integer
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_shift" ON "sheets" USING btree ("shift","key_id");