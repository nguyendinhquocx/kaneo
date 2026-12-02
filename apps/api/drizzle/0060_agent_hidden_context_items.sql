CREATE TABLE "owner_mutation_receipt" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_user_id" text NOT NULL,
	"operation" text NOT NULL,
	"client_action_key_hash" text NOT NULL,
	"request_fingerprint" text,
	"result_task_id" text,
	"result_activity_id" text,
	"state" text DEFAULT 'committed' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "owner_mutation_receipt_actor_operation_key_unique" UNIQUE("actor_user_id","operation","client_action_key_hash")
);
--> statement-breakpoint
ALTER TABLE "activity" ADD COLUMN "agent_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "agent_hidden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "owner_mutation_receipt" ADD CONSTRAINT "owner_mutation_receipt_actor_user_id_user_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "owner_mutation_receipt_expires_at_idx" ON "owner_mutation_receipt" USING btree ("expires_at");