-- Better Auth's rate-limit counters, so limits hold across every copy of the
-- Worker (the default in-memory counters are per copy and reset often).
-- Taken from: npx auth generate --config auth.schema.ts (rateLimit storage "database").
-- Apply with: npx wrangler d1 migrations apply learn-mcp-step-04-auth --local (then --remote)

create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
