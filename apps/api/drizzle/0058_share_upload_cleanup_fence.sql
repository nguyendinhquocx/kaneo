CREATE TABLE "share_upload_cleanup" (
	"object_key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
