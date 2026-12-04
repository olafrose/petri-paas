ALTER TYPE "public"."build_provider" ADD VALUE 'compose';--> statement-breakpoint
ALTER TABLE "builds" ADD COLUMN "services" jsonb;