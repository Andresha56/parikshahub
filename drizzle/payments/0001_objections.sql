CREATE TABLE "payables" (
	"ref_id" text PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"amount" integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "one_live_objection_order" ON "orders" USING btree ("ref_id") WHERE purpose = 'OBJECTION' and status in ('CREATED', 'PAID');