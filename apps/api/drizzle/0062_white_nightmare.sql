ALTER TABLE "asset_upload_cleanup_intent" ADD COLUMN "expected_size" integer;--> statement-breakpoint
ALTER TABLE "asset_upload_cleanup_intent" ADD COLUMN "expires_at" timestamp;