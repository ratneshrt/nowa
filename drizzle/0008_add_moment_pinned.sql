ALTER TABLE "moments" ADD COLUMN IF NOT EXISTS "featured" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "moments" ADD COLUMN IF NOT EXISTS "pinned" boolean DEFAULT false NOT NULL;
