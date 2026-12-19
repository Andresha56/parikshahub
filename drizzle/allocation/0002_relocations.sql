CREATE TABLE "relocations" (
	"centre_id" integer NOT NULL,
	"applicant_id" uuid NOT NULL,
	"from_seat" text NOT NULL,
	"to_seat" text,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "relocations_centre_id_applicant_id_pk" PRIMARY KEY("centre_id","applicant_id")
);
