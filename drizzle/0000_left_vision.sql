CREATE SCHEMA IF NOT EXISTS "seoflow";
--> statement-breakpoint
CREATE TYPE "seoflow"."crawl_status" AS ENUM('queued', 'running', 'completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "seoflow"."issue_severity" AS ENUM('critical', 'high', 'medium', 'low', 'info');--> statement-breakpoint
CREATE TYPE "seoflow"."organization_role" AS ENUM('owner', 'admin', 'seo_manager', 'editor', 'viewer');--> statement-breakpoint
CREATE TYPE "seoflow"."platform_role" AS ENUM('user', 'super_admin');--> statement-breakpoint
CREATE TYPE "seoflow"."subscription_status" AS ENUM('trialing', 'active', 'past_due', 'cancelled', 'incomplete');--> statement-breakpoint
CREATE TABLE "seoflow"."account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."admin_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid,
	"user_id" text NOT NULL,
	"title" text DEFAULT 'SEO assistant' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"provider_id" uuid,
	"model_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_models" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider_id" uuid NOT NULL,
	"model_id" text NOT NULL,
	"display_name" text NOT NULL,
	"capabilities" text[] DEFAULT '{}' NOT NULL,
	"input_cost_per_million" numeric(12, 6),
	"output_cost_per_million" numeric(12, 6),
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"display_name" text NOT NULL,
	"adapter" text NOT NULL,
	"base_url" text NOT NULL,
	"secret_ciphertext" text,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_providers_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_task_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task" text NOT NULL,
	"model_id" uuid NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."ai_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid,
	"user_id" text NOT NULL,
	"provider_id" uuid,
	"model_id" uuid,
	"task" text NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"estimated_cost" numeric(12, 8) DEFAULT '0' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."audit_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"crawl_id" uuid NOT NULL,
	"overall_score" integer NOT NULL,
	"category_scores" jsonb NOT NULL,
	"issue_counts" jsonb NOT NULL,
	"score_methodology_version" text NOT NULL,
	"generated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_reports_crawl_id_unique" UNIQUE("crawl_id")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."backlink_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"target" text NOT NULL,
	"total_backlinks" numeric(20, 0),
	"referring_domains" numeric(20, 0),
	"referring_main_domains" numeric(20, 0),
	"referring_ips" numeric(20, 0),
	"domain_rank" real,
	"source_task_id" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."billing_checkout_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"reference" text NOT NULL,
	"provider_checkout_id" text,
	"checkout_url" text,
	"status" text DEFAULT 'creating' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_checkout_sessions_reference_unique" UNIQUE("reference")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."competitor_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"competitor_domain" text NOT NULL,
	"intersections" integer,
	"average_position" real,
	"source_task_id" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."content_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"created_by" text NOT NULL,
	"title" text NOT NULL,
	"document_type" text DEFAULT 'article' NOT NULL,
	"target_keyword" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."content_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"document_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"change_summary" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."crawl_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"requested_by" text NOT NULL,
	"status" "seoflow"."crawl_status" DEFAULT 'queued' NOT NULL,
	"queue_job_id" text,
	"page_limit" integer NOT NULL,
	"pages_discovered" integer DEFAULT 0 NOT NULL,
	"pages_processed" integer DEFAULT 0 NOT NULL,
	"current_url" text,
	"error_message" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."crawl_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"crawl_id" uuid NOT NULL,
	"source_page_id" uuid NOT NULL,
	"target_url" text NOT NULL,
	"anchor_text" text,
	"link_type" text NOT NULL,
	"rel" text,
	"target_status_code" integer,
	"is_broken" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."crawled_pages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"crawl_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"url" text NOT NULL,
	"final_url" text NOT NULL,
	"depth" integer DEFAULT 0 NOT NULL,
	"status_code" integer,
	"content_type" text,
	"html_bytes" integer,
	"title" text,
	"title_count" integer DEFAULT 0 NOT NULL,
	"meta_description" text,
	"description_count" integer DEFAULT 0 NOT NULL,
	"canonical_url" text,
	"canonical_count" integer DEFAULT 0 NOT NULL,
	"h1" text,
	"h1_count" integer DEFAULT 0 NOT NULL,
	"headings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"robots_directives" text[] DEFAULT '{}' NOT NULL,
	"viewport" text,
	"hreflang_count" integer DEFAULT 0 NOT NULL,
	"structured_data_types" text[] DEFAULT '{}' NOT NULL,
	"structured_data_error_count" integer DEFAULT 0 NOT NULL,
	"mixed_content_count" integer DEFAULT 0 NOT NULL,
	"word_count" integer DEFAULT 0 NOT NULL,
	"text_hash" text,
	"image_count" integer DEFAULT 0 NOT NULL,
	"images_without_alt" integer DEFAULT 0 NOT NULL,
	"inbound_link_count" integer DEFAULT 0 NOT NULL,
	"outbound_internal_link_count" integer DEFAULT 0 NOT NULL,
	"redirect_chain" text[] DEFAULT '{}' NOT NULL,
	"error_message" text,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."keyword_metrics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"keyword_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"estimated_search_volume" integer,
	"difficulty" real,
	"cpc" numeric(12, 4),
	"organic_clicks" integer,
	"impressions" integer,
	"average_position" real,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_payload" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."keywords" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"phrase" text NOT NULL,
	"country" text,
	"language" text,
	"intent" text,
	"group_name" text,
	"source" text,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."organization_invitations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"email" text NOT NULL,
	"role" "seoflow"."organization_role" DEFAULT 'viewer' NOT NULL,
	"token_hash" text NOT NULL,
	"invited_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_invitations_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."organization_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"role" "seoflow"."organization_role" DEFAULT 'viewer' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."organizations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."payment_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"price_monthly" numeric(10, 2) DEFAULT '0' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"crawl_page_limit" integer NOT NULL,
	"project_limit" integer NOT NULL,
	"tracked_keyword_limit" integer NOT NULL,
	"ai_credits" integer NOT NULL,
	"stripe_price_id" text,
	"paystack_plan_code" text,
	"features" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."project_integrations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"account_label" text,
	"external_property_id" text,
	"credentials_ciphertext" text,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"connected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"name" text NOT NULL,
	"website_url" text NOT NULL,
	"normalized_host" text NOT NULL,
	"target_country" text,
	"target_language" text,
	"created_by" text NOT NULL,
	"crawl_page_limit" integer DEFAULT 100 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."rank_observations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"keyword_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"position" integer,
	"result_url" text,
	"device" text DEFAULT 'desktop' NOT NULL,
	"location" text,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"source_payload" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."rate_limit_buckets" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"reset_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."report_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"crawl_id" uuid NOT NULL,
	"created_by" text NOT NULL,
	"format" text NOT NULL,
	"object_key" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "report_artifacts_object_key_unique" UNIQUE("object_key")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."seo_data_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"operation" text NOT NULL,
	"external_task_id" text,
	"estimated_cost" numeric(12, 8),
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."seo_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"crawl_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"page_id" uuid,
	"issue_key" text NOT NULL,
	"url" text NOT NULL,
	"category" text NOT NULL,
	"severity" "seoflow"."issue_severity" NOT NULL,
	"description" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"recommendation" text NOT NULL,
	"rule_version" text NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"provider" text DEFAULT 'internal' NOT NULL,
	"provider_customer_id" text,
	"provider_subscription_id" text,
	"provider_action_token_ciphertext" text,
	"status" "seoflow"."subscription_status" DEFAULT 'active' NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriptions_organization_id_unique" UNIQUE("organization_id")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."system_settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."usage_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"metric" text NOT NULL,
	"quantity" integer DEFAULT 0 NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seoflow"."user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"platform_role" "seoflow"."platform_role" DEFAULT 'user' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "seoflow"."verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seoflow"."account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."admin_audit_logs" ADD CONSTRAINT "admin_audit_logs_actor_id_user_id_fk" FOREIGN KEY ("actor_id") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_conversations" ADD CONSTRAINT "ai_conversations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_conversations" ADD CONSTRAINT "ai_conversations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_conversations" ADD CONSTRAINT "ai_conversations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_messages" ADD CONSTRAINT "ai_messages_conversation_id_ai_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "seoflow"."ai_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_messages" ADD CONSTRAINT "ai_messages_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "seoflow"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_messages" ADD CONSTRAINT "ai_messages_model_id_ai_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "seoflow"."ai_models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_models" ADD CONSTRAINT "ai_models_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "seoflow"."ai_providers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_providers" ADD CONSTRAINT "ai_providers_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_task_assignments" ADD CONSTRAINT "ai_task_assignments_model_id_ai_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "seoflow"."ai_models"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_usage" ADD CONSTRAINT "ai_usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_usage" ADD CONSTRAINT "ai_usage_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_usage" ADD CONSTRAINT "ai_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_usage" ADD CONSTRAINT "ai_usage_provider_id_ai_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "seoflow"."ai_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."ai_usage" ADD CONSTRAINT "ai_usage_model_id_ai_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "seoflow"."ai_models"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."audit_reports" ADD CONSTRAINT "audit_reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."audit_reports" ADD CONSTRAINT "audit_reports_crawl_id_crawl_jobs_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "seoflow"."crawl_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."backlink_snapshots" ADD CONSTRAINT "backlink_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."billing_checkout_sessions" ADD CONSTRAINT "billing_checkout_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."billing_checkout_sessions" ADD CONSTRAINT "billing_checkout_sessions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "seoflow"."plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."competitor_snapshots" ADD CONSTRAINT "competitor_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."content_documents" ADD CONSTRAINT "content_documents_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."content_documents" ADD CONSTRAINT "content_documents_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."content_revisions" ADD CONSTRAINT "content_revisions_document_id_content_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "seoflow"."content_documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."content_revisions" ADD CONSTRAINT "content_revisions_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawl_jobs" ADD CONSTRAINT "crawl_jobs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawl_jobs" ADD CONSTRAINT "crawl_jobs_requested_by_user_id_fk" FOREIGN KEY ("requested_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawl_links" ADD CONSTRAINT "crawl_links_crawl_id_crawl_jobs_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "seoflow"."crawl_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawl_links" ADD CONSTRAINT "crawl_links_source_page_id_crawled_pages_id_fk" FOREIGN KEY ("source_page_id") REFERENCES "seoflow"."crawled_pages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawled_pages" ADD CONSTRAINT "crawled_pages_crawl_id_crawl_jobs_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "seoflow"."crawl_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."crawled_pages" ADD CONSTRAINT "crawled_pages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."keyword_metrics" ADD CONSTRAINT "keyword_metrics_keyword_id_keywords_id_fk" FOREIGN KEY ("keyword_id") REFERENCES "seoflow"."keywords"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."keywords" ADD CONSTRAINT "keywords_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."keywords" ADD CONSTRAINT "keywords_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."organization_invitations" ADD CONSTRAINT "organization_invitations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."organization_invitations" ADD CONSTRAINT "organization_invitations_invited_by_user_id_fk" FOREIGN KEY ("invited_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."organization_members" ADD CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."organization_members" ADD CONSTRAINT "organization_members_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."organizations" ADD CONSTRAINT "organizations_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."project_integrations" ADD CONSTRAINT "project_integrations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."projects" ADD CONSTRAINT "projects_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."projects" ADD CONSTRAINT "projects_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."rank_observations" ADD CONSTRAINT "rank_observations_keyword_id_keywords_id_fk" FOREIGN KEY ("keyword_id") REFERENCES "seoflow"."keywords"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."report_artifacts" ADD CONSTRAINT "report_artifacts_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."report_artifacts" ADD CONSTRAINT "report_artifacts_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."report_artifacts" ADD CONSTRAINT "report_artifacts_crawl_id_crawl_jobs_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "seoflow"."crawl_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."report_artifacts" ADD CONSTRAINT "report_artifacts_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_data_usage" ADD CONSTRAINT "seo_data_usage_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_data_usage" ADD CONSTRAINT "seo_data_usage_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_data_usage" ADD CONSTRAINT "seo_data_usage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_issues" ADD CONSTRAINT "seo_issues_crawl_id_crawl_jobs_id_fk" FOREIGN KEY ("crawl_id") REFERENCES "seoflow"."crawl_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_issues" ADD CONSTRAINT "seo_issues_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "seoflow"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."seo_issues" ADD CONSTRAINT "seo_issues_page_id_crawled_pages_id_fk" FOREIGN KEY ("page_id") REFERENCES "seoflow"."crawled_pages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "seoflow"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."subscriptions" ADD CONSTRAINT "subscriptions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."subscriptions" ADD CONSTRAINT "subscriptions_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "seoflow"."plans"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."system_settings" ADD CONSTRAINT "system_settings_updated_by_user_id_fk" FOREIGN KEY ("updated_by") REFERENCES "seoflow"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seoflow"."usage_records" ADD CONSTRAINT "usage_records_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "seoflow"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_user_id_idx" ON "seoflow"."account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_provider_account_uq" ON "seoflow"."account" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "admin_audit_actor_time_idx" ON "seoflow"."admin_audit_logs" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_conversations_org_idx" ON "seoflow"."ai_conversations" USING btree ("organization_id","updated_at");--> statement-breakpoint
CREATE INDEX "ai_messages_conversation_idx" ON "seoflow"."ai_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_model_provider_id_uq" ON "seoflow"."ai_models" USING btree ("provider_id","model_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_task_model_uq" ON "seoflow"."ai_task_assignments" USING btree ("task","model_id");--> statement-breakpoint
CREATE INDEX "ai_task_assignment_lookup_idx" ON "seoflow"."ai_task_assignments" USING btree ("task","priority");--> statement-breakpoint
CREATE INDEX "ai_usage_org_time_idx" ON "seoflow"."ai_usage" USING btree ("organization_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_reports_project_generated_idx" ON "seoflow"."audit_reports" USING btree ("project_id","generated_at");--> statement-breakpoint
CREATE INDEX "backlink_snapshots_project_time_idx" ON "seoflow"."backlink_snapshots" USING btree ("project_id","observed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_checkout_one_pending_org_uq" ON "seoflow"."billing_checkout_sessions" USING btree ("organization_id") WHERE "status" in ('creating', 'pending');--> statement-breakpoint
CREATE INDEX "billing_checkout_org_status_idx" ON "seoflow"."billing_checkout_sessions" USING btree ("organization_id","status");--> statement-breakpoint
CREATE INDEX "competitor_snapshots_project_time_idx" ON "seoflow"."competitor_snapshots" USING btree ("project_id","observed_at");--> statement-breakpoint
CREATE INDEX "competitor_snapshots_project_domain_idx" ON "seoflow"."competitor_snapshots" USING btree ("project_id","competitor_domain");--> statement-breakpoint
CREATE INDEX "content_documents_project_idx" ON "seoflow"."content_documents" USING btree ("project_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "content_revision_version_uq" ON "seoflow"."content_revisions" USING btree ("document_id","version");--> statement-breakpoint
CREATE INDEX "crawl_jobs_project_created_idx" ON "seoflow"."crawl_jobs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "crawl_jobs_status_idx" ON "seoflow"."crawl_jobs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "crawl_links_crawl_target_idx" ON "seoflow"."crawl_links" USING btree ("crawl_id","target_url");--> statement-breakpoint
CREATE INDEX "crawl_links_source_idx" ON "seoflow"."crawl_links" USING btree ("source_page_id");--> statement-breakpoint
CREATE UNIQUE INDEX "crawled_page_crawl_url_uq" ON "seoflow"."crawled_pages" USING btree ("crawl_id","url");--> statement-breakpoint
CREATE INDEX "crawled_pages_project_url_idx" ON "seoflow"."crawled_pages" USING btree ("project_id","url");--> statement-breakpoint
CREATE INDEX "crawled_pages_hash_idx" ON "seoflow"."crawled_pages" USING btree ("crawl_id","text_hash");--> statement-breakpoint
CREATE INDEX "keyword_metrics_history_idx" ON "seoflow"."keyword_metrics" USING btree ("keyword_id","observed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "keyword_project_phrase_country_uq" ON "seoflow"."keywords" USING btree ("project_id","phrase","country");--> statement-breakpoint
CREATE INDEX "keywords_project_idx" ON "seoflow"."keywords" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "organization_invitations_org_idx" ON "seoflow"."organization_invitations" USING btree ("organization_id","email");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_member_uq" ON "seoflow"."organization_members" USING btree ("organization_id","user_id");--> statement-breakpoint
CREATE INDEX "organization_members_user_idx" ON "seoflow"."organization_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_provider_event_uq" ON "seoflow"."payment_webhook_events" USING btree ("provider","event_id");--> statement-breakpoint
CREATE INDEX "payment_webhook_received_idx" ON "seoflow"."payment_webhook_events" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_integration_provider_uq" ON "seoflow"."project_integrations" USING btree ("project_id","provider");--> statement-breakpoint
CREATE INDEX "projects_org_idx" ON "seoflow"."projects" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_org_host_uq" ON "seoflow"."projects" USING btree ("organization_id","normalized_host");--> statement-breakpoint
CREATE INDEX "rank_observations_keyword_time_idx" ON "seoflow"."rank_observations" USING btree ("keyword_id","observed_at");--> statement-breakpoint
CREATE INDEX "rate_limit_reset_idx" ON "seoflow"."rate_limit_buckets" USING btree ("reset_at");--> statement-breakpoint
CREATE INDEX "report_artifacts_project_time_idx" ON "seoflow"."report_artifacts" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "report_artifacts_crawl_idx" ON "seoflow"."report_artifacts" USING btree ("crawl_id");--> statement-breakpoint
CREATE INDEX "seo_data_usage_org_time_idx" ON "seoflow"."seo_data_usage" USING btree ("organization_id","requested_at");--> statement-breakpoint
CREATE INDEX "seo_data_usage_project_time_idx" ON "seoflow"."seo_data_usage" USING btree ("project_id","requested_at");--> statement-breakpoint
CREATE INDEX "seo_issues_project_crawl_idx" ON "seoflow"."seo_issues" USING btree ("project_id","crawl_id");--> statement-breakpoint
CREATE INDEX "seo_issues_severity_idx" ON "seoflow"."seo_issues" USING btree ("crawl_id","severity");--> statement-breakpoint
CREATE INDEX "session_user_id_idx" ON "seoflow"."session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_provider_id_uq" ON "seoflow"."subscriptions" USING btree ("provider","provider_subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "usage_org_metric_period_uq" ON "seoflow"."usage_records" USING btree ("organization_id","metric","period_start");--> statement-breakpoint
CREATE INDEX "usage_org_period_idx" ON "seoflow"."usage_records" USING btree ("organization_id","period_start");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "seoflow"."verification" USING btree ("identifier");