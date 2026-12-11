CREATE TABLE "asset_upload_cleanup_intent" (
	"object_key" text PRIMARY KEY NOT NULL,
	"owner_type" text NOT NULL,
	"owner_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "source_object_key" text;--> statement-breakpoint
ALTER TABLE "asset" ADD COLUMN "pending_until" timestamp;--> statement-breakpoint
ALTER TABLE "document_comment" ADD COLUMN "agent_actor" jsonb;--> statement-breakpoint
ALTER TABLE "document_comment" ADD COLUMN "client_action_key" text;--> statement-breakpoint
ALTER TABLE "document_comment" ADD COLUMN "client_action_fingerprint" text;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "created_by_agent_actor" jsonb;--> statement-breakpoint
ALTER TABLE "document" ADD COLUMN "last_edited_by_agent_actor" jsonb;--> statement-breakpoint
CREATE INDEX "asset_upload_cleanup_state_created_idx" ON "asset_upload_cleanup_intent" USING btree ("state","created_at");--> statement-breakpoint
CREATE INDEX "asset_sourceObjectKey_idx" ON "asset" USING btree ("source_object_key");--> statement-breakpoint
CREATE INDEX "asset_pendingUntil_idx" ON "asset" USING btree ("pending_until");--> statement-breakpoint
CREATE UNIQUE INDEX "document_comment_user_client_action_unique" ON "document_comment" USING btree ("user_id","client_action_key") WHERE client_action_key is not null;