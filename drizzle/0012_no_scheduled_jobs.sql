DELETE FROM "settings" WHERE "key" IN ('last_tick_at', 'prev_tick_at');--> statement-breakpoint
DELETE FROM "secrets" WHERE "key" IN ('LLM_ORDER', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL', 'QSTASH_CURRENT_SIGNING_KEY', 'QSTASH_NEXT_SIGNING_KEY', 'TICK_SECRET', 'LANGUAGE', 'ASSISTANT_NAME');--> statement-breakpoint
ALTER TABLE "goals" DROP CONSTRAINT "goals_automation_id_automations_id_fk";
--> statement-breakpoint
ALTER TABLE "goals" DROP COLUMN "automation_id";--> statement-breakpoint
ALTER TABLE "automation_reports" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "automations" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "helpers" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "model_events" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "automation_reports" CASCADE;--> statement-breakpoint
DROP TABLE "automations" CASCADE;--> statement-breakpoint
DROP TABLE "helpers" CASCADE;--> statement-breakpoint
DROP TABLE "model_events" CASCADE;
