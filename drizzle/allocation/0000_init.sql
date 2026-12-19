CREATE TABLE "candidates" (
	"applicant_id" uuid PRIMARY KEY NOT NULL,
	"app_no" integer,
	"applied_at" text,
	"prefs" integer[],
	"gf" boolean DEFAULT false NOT NULL,
	"scribe" boolean DEFAULT false NOT NULL,
	"registered" boolean DEFAULT false NOT NULL,
	"fee_cleared" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"district" integer NOT NULL,
	"capacity" integer NOT NULL,
	"ground_floor" integer NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL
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
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"activate" boolean NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"input_hash" text,
	"result_hash" text,
	"candidates" integer,
	"seated" integer,
	"unallocated" integer,
	"duration_ms" integer,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"run_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"centre_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"scribe_seat_no" integer,
	"ground_floor" boolean NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "seats_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "unallocated" (
	"run_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	CONSTRAINT "unallocated_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id")
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished" ON "outbox" USING btree ("seq") WHERE published_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "one_active_run" ON "runs" USING btree ("active") WHERE active;--> statement-breakpoint
CREATE UNIQUE INDEX "one_per_seat" ON "seats" USING btree ("run_id","centre_id","shift","seat_no");