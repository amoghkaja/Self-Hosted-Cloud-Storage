CREATE TYPE "public"."blob_damage" AS ENUM('changed', 'unreadable', 'missing');--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"subject" text NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "blobs" ADD COLUMN "verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "blobs" ADD COLUMN "damage" "blob_damage";--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_open_key" ON "alerts" USING btree ("kind","subject") WHERE "alerts"."resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "blobs_verified_idx" ON "blobs" USING btree ("verified_at" NULLS FIRST,"id");--> statement-breakpoint
CREATE INDEX "blobs_damage_idx" ON "blobs" USING btree ("damage") WHERE "blobs"."damage" IS NOT NULL;