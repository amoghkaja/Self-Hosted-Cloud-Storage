ALTER TABLE "blobs" ADD COLUMN "moved_from" uuid;--> statement-breakpoint
ALTER TABLE "storage_volumes" ADD COLUMN "landing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "blobs" ADD CONSTRAINT "blobs_moved_from_storage_volumes_id_fk" FOREIGN KEY ("moved_from") REFERENCES "public"."storage_volumes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "blobs_moved_from_idx" ON "blobs" USING btree ("moved_from") WHERE "blobs"."moved_from" IS NOT NULL;