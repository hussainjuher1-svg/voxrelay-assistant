-- Phase R1: a handoff's contact is personal data — store ciphertext + hash + mask
ALTER TABLE "handoffs" RENAME COLUMN "contact" TO "contact_encrypted";--> statement-breakpoint
ALTER TABLE "handoffs" ADD COLUMN "contact_hash" text;--> statement-breakpoint
ALTER TABLE "handoffs" ADD COLUMN "contact_masked" text;
