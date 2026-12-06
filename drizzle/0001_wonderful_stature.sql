CREATE TYPE "public"."feedback_kind" AS ENUM('rating', 'unknown');--> statement-breakpoint
ALTER TABLE "feedback" ALTER COLUMN "rating" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "conversation_id" uuid;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "kind" "feedback_kind" DEFAULT 'rating' NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "intent" text;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "user_text_redacted" text;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "step_log" jsonb;--> statement-breakpoint
ALTER TABLE "feedback" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_conversation_id_idx" ON "feedback" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "feedback_kind_idx" ON "feedback" USING btree ("kind");--> statement-breakpoint
CREATE INDEX "feedback_created_at_idx" ON "feedback" USING btree ("created_at");