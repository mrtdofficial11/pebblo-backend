ALTER TABLE "subscriptions" ADD COLUMN "resume_plan" text;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "resume_cycle" text;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "paused_until" timestamp with time zone;