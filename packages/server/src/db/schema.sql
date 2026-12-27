-- The tables of opencode 2.6.7 that this server uses, as they are there, so that both can be compared row by row. A database
-- made by version 0.1.0 has the others as well, and nothing in them.

CREATE TABLE "credential" (
  "id" text PRIMARY KEY,
  "integration_id" text,
  "label" text NOT NULL,
  "value" text NOT NULL,
  "connector_id" text,
  "method_id" text,
  "active" integer,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "event_sequence" (
  "aggregate_id" text PRIMARY KEY,
  "seq" integer NOT NULL,
  "owner_id" text
);

CREATE TABLE "job" (
  "notification_id" text PRIMARY KEY,
  "id" text NOT NULL,
  "session_id" text NOT NULL,
  "child_session_id" text,
  "kind" text NOT NULL,
  "title" text,
  "status" text NOT NULL,
  "output" text,
  "error" text,
  "recovery" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "kv" (
  "key" text PRIMARY KEY,
  "value" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "permission" (
  "id" text PRIMARY KEY,
  "project_id" text NOT NULL,
  "action" text NOT NULL,
  "resource" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "fk_permission_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "project" (
  "id" text PRIMARY KEY,
  "worktree" text NOT NULL,
  "vcs" text,
  "name" text,
  "icon_url" text,
  "icon_url_override" text,
  "icon_color" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "time_initialized" integer,
  "time_active" integer DEFAULT 0 NOT NULL,
  "time_archived" integer,
  "sandboxes" text NOT NULL,
  "commands" text
);

CREATE TABLE "instruction_blob" (
  "hash" text PRIMARY KEY,
  "value" text
);

CREATE TABLE "instruction_entry" (
  "session_id" text NOT NULL,
  "key" text NOT NULL,
  "value" text,
  "removed" integer DEFAULT false NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "instruction_entry_pk" PRIMARY KEY("session_id", "key"),
  CONSTRAINT "fk_instruction_entry_session_id_session_v2_id_fk" FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
);

CREATE TABLE "instruction_state" (
  "session_id" text PRIMARY KEY,
  "epoch_start" integer NOT NULL,
  "through_seq" integer NOT NULL,
  "initial_values" text NOT NULL,
  "current_values" text NOT NULL,
  CONSTRAINT "fk_instruction_state_session_id_session_v2_id_fk" FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
);

CREATE TABLE "session_inbox" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "type" text NOT NULL,
  "payload" text NOT NULL,
  "delivery" text NOT NULL,
  "wake_on_restart" integer DEFAULT false NOT NULL,
  "enqueued_seq" integer NOT NULL,
  "time_created" integer NOT NULL,
  CONSTRAINT "fk_session_inbox_session_id_session_v2_id_fk" FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
);

CREATE TABLE "session_message" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "type" text NOT NULL,
  "seq" integer NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_session_message_session_id_session_v2_id_fk" FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
);

CREATE TABLE "session_part" (
  "message_id" text NOT NULL,
  "session_id" text NOT NULL,
  "ordinal" integer NOT NULL,
  "type" text NOT NULL,
  "call_id" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "session_part_pk" PRIMARY KEY("message_id", "ordinal"),
  CONSTRAINT "fk_session_part_message_id_session_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "session_message"("id") ON DELETE CASCADE,
  CONSTRAINT "fk_session_part_session_id_session_v2_id_fk" FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
);

CREATE TABLE "session_v2" (
  "id" text PRIMARY KEY,
  "project_id" text NOT NULL,
  "workspace_id" text,
  "parent_id" text,
  "fork_session_id" text,
  "fork_boundary" text,
  "slug" text NOT NULL,
  "directory" text NOT NULL,
  "path" text,
  "title" text,
  "version" text NOT NULL,
  "share_url" text,
  "summary_additions" integer,
  "summary_deletions" integer,
  "summary_files" integer,
  "summary_diffs" text,
  "metadata" text,
  "cost" real DEFAULT 0 NOT NULL,
  "tokens_input" integer DEFAULT 0 NOT NULL,
  "tokens_output" integer DEFAULT 0 NOT NULL,
  "tokens_reasoning" integer DEFAULT 0 NOT NULL,
  "tokens_cache_read" integer DEFAULT 0 NOT NULL,
  "tokens_cache_write" integer DEFAULT 0 NOT NULL,
  "revert" text,
  "permission" text,
  "agent" text,
  "model" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "time_busy" integer,
  "time_idle" integer,
  "time_viewed" integer,
  "idle_outcome" text,
  "time_compacting" integer,
  "time_archived" integer,
  "time_suspended" integer,
  "resume_attempts" integer DEFAULT 0 NOT NULL,
  "doorbell" integer DEFAULT false NOT NULL,
  CONSTRAINT "fk_session_v2_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "worktree" (
  "project_id" text NOT NULL,
  "directory" text NOT NULL,
  "strategy" text,
  "time_created" integer NOT NULL,
  CONSTRAINT "worktree_pk" PRIMARY KEY("project_id", "directory"),
  CONSTRAINT "fk_worktree_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);
CREATE INDEX "job_session_idx" ON "job" ("session_id");
CREATE INDEX "job_child_session_idx" ON "job" ("child_session_id");
CREATE INDEX "job_id_idx" ON "job" ("id");
CREATE UNIQUE INDEX "permission_project_action_resource_idx" ON "permission" ("project_id","action","resource");
CREATE INDEX "session_inbox_session_delivery_seq_idx" ON "session_inbox" ("session_id","delivery","enqueued_seq");
CREATE UNIQUE INDEX "session_inbox_session_enqueued_seq_idx" ON "session_inbox" ("session_id","enqueued_seq");
CREATE UNIQUE INDEX "session_message_session_seq_idx" ON "session_message" ("session_id","seq");
CREATE INDEX "session_message_session_type_seq_idx" ON "session_message" ("session_id","type","seq");
CREATE INDEX "session_message_session_time_created_id_idx" ON "session_message" ("session_id","time_created","id");
CREATE INDEX "session_message_time_created_idx" ON "session_message" ("time_created");
CREATE INDEX "session_part_session_message_idx" ON "session_part" ("session_id","message_id","ordinal");
CREATE INDEX "session_v2_project_idx" ON "session_v2" ("project_id");
CREATE INDEX "session_v2_workspace_idx" ON "session_v2" ("workspace_id");
CREATE INDEX "session_v2_parent_time_updated_idx" ON "session_v2" ("parent_id","time_updated");
CREATE INDEX "session_v2_time_suspended_idx" ON "session_v2" ("time_suspended") WHERE "session_v2"."time_suspended" is not null;
CREATE INDEX "session_v2_doorbell_idx" ON "session_v2" ("id") WHERE "session_v2"."doorbell" = 1;
