CREATE TABLE "agent_delegation_grant" (
	"id" text PRIMARY KEY NOT NULL,
	"parent_binding_id" text NOT NULL,
	"parent_binding_generation" integer DEFAULT 1 NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"parent_task_id" text NOT NULL,
	"root_task_id" text NOT NULL,
	"target_session_id" text,
	"target_principal_id" text,
	"claimed_session_id" text,
	"agent_principal_id" text,
	"status" text DEFAULT 'prepared' NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"invite_hash" text,
	"invite_expires_at" timestamp,
	"capability_hash" text,
	"capability_expires_at" timestamp,
	"vault_doc_ids_json" text DEFAULT '[]' NOT NULL,
	"vault_write_doc_ids_json" text DEFAULT '[]' NOT NULL,
	"vault_create_project_id" text,
	"checkpoint_summary" text,
	"checkpoint_at" timestamp,
	"claimed_at" timestamp,
	"expires_at" timestamp NOT NULL,
	"released_at" timestamp,
	"revoked_at" timestamp,
	"revoked_reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_session_message" (
	"id" text PRIMARY KEY NOT NULL,
	"comment_id" text NOT NULL,
	"task_id" text NOT NULL,
	"recipient_session_id" text NOT NULL,
	"recipient_principal_id" text,
	"sender_user_id" text NOT NULL,
	"sender_session_id" text,
	"attempt_id" text NOT NULL,
	"client_action_key" text,
	"resend_action_key" text,
	"credential_fingerprint" text,
	"auth_mode" text,
	"source_binding_id" text,
	"source_binding_generation" integer,
	"comment_updated_at" timestamp,
	"comment_content_hash" text,
	"state" text DEFAULT 'queued' NOT NULL,
	"claimed_at" timestamp,
	"claimed_lease_expires_at" timestamp,
	"enqueued_at" timestamp,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "agent_session_message_attempt_unique" UNIQUE("comment_id","recipient_session_id","attempt_id")
);
--> statement-breakpoint
ALTER TABLE "agent_delegation_grant" ADD CONSTRAINT "agent_delegation_grant_parent_binding_id_agent_session_binding_id_fk" FOREIGN KEY ("parent_binding_id") REFERENCES "public"."agent_session_binding"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_delegation_grant" ADD CONSTRAINT "agent_delegation_grant_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_delegation_grant" ADD CONSTRAINT "agent_delegation_grant_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."project"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_delegation_grant" ADD CONSTRAINT "agent_delegation_grant_parent_task_id_task_id_fk" FOREIGN KEY ("parent_task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_delegation_grant" ADD CONSTRAINT "agent_delegation_grant_root_task_id_task_id_fk" FOREIGN KEY ("root_task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_delegation_parent_idx" ON "agent_delegation_grant" USING btree ("parent_binding_id");--> statement-breakpoint
CREATE INDEX "agent_delegation_root_idx" ON "agent_delegation_grant" USING btree ("root_task_id");--> statement-breakpoint
CREATE INDEX "agent_delegation_claimed_session_idx" ON "agent_delegation_grant" USING btree ("claimed_session_id");--> statement-breakpoint
CREATE INDEX "agent_delegation_target_session_idx" ON "agent_delegation_grant" USING btree ("target_session_id");--> statement-breakpoint
CREATE INDEX "agent_delegation_invite_hash_idx" ON "agent_delegation_grant" USING btree ("invite_hash");--> statement-breakpoint
CREATE INDEX "agent_delegation_capability_hash_idx" ON "agent_delegation_grant" USING btree ("capability_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_delegation_active_claimed_session_unique" ON "agent_delegation_grant" USING btree ("claimed_session_id") WHERE claimed_session_id IS NOT NULL AND status IN ('active', 'ready_for_review');--> statement-breakpoint
CREATE UNIQUE INDEX "agent_session_message_resend_key_unique" ON "agent_session_message" USING btree ("resend_action_key") WHERE resend_action_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agent_session_message_recipient_state_idx" ON "agent_session_message" USING btree ("recipient_session_id","state");--> statement-breakpoint
CREATE INDEX "agent_session_message_comment_idx" ON "agent_session_message" USING btree ("comment_id");--> statement-breakpoint
CREATE INDEX "agent_session_message_source_binding_idx" ON "agent_session_message" USING btree ("source_binding_id");