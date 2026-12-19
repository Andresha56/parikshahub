CREATE TABLE "decisions" (
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"upheld" boolean NOT NULL,
	"note" text NOT NULL,
	CONSTRAINT "decisions_shift_question_pk" PRIMARY KEY("shift","question")
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"claim" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "one_objection_per_question" UNIQUE("applicant_id","shift","question")
);
