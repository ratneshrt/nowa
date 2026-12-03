CREATE TABLE IF NOT EXISTS "locations" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "label" text NOT NULL,
  "place" text NOT NULL,
  "lat" double precision NOT NULL,
  "lon" double precision NOT NULL,
  "timezone" text NOT NULL,
  "origin" "origin_type",
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "locations_created_at_idx" ON "locations" ("created_at" DESC);
