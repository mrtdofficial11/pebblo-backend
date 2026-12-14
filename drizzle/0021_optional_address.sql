ALTER TABLE "billing_details" ALTER COLUMN "address" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_details" ALTER COLUMN "city" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "billing_details" ALTER COLUMN "postal_code" DROP NOT NULL;