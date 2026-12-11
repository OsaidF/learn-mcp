-- Step 20: which company each Stripe Checkout session (and the subscription it
-- became) belongs to. The Stripe webhook arrives with no signed-in company;
-- this table is how it finds one: from the server's OWN record of the session
-- it created for a signed-in admin, never from the event's metadata or
-- anything a client sent.
--
-- It lives in this auth database, beside the tenants catalog, for the same
-- reason the catalog does: it is routing metadata read before any company is
-- known (Neon's row-level security would hide every company's rows at that
-- point). It holds no plan and no business data; the plan itself is in Neon
-- (company_plans, migration 0018 there).
--
-- Written only by change_plan (a new row per Checkout session) and the
-- webhook (filling in the customer and subscription once Stripe confirms).
--
-- Apply with: npx wrangler d1 migrations apply learn-mcp-step-20-auth --local (then --remote)

create table "billing_checkouts" (
  "session_id"      text not null primary key check ("session_id" glob 'cs_*'),
  "org_id"          text not null references "organization" ("id") on delete cascade,
  -- The admin who started it (from the verified token), for the record.
  "created_by"      text not null,
  "plan"            text not null check ("plan" in ('pro', 'team')),
  -- Filled in by the webhook when Stripe says the session completed.
  "customer_id"     text check ("customer_id" is null or "customer_id" glob 'cus_*'),
  "subscription_id" text unique check ("subscription_id" is null or "subscription_id" glob 'sub_*'),
  "created_at"      integer not null default (unixepoch() * 1000),
  "completed_at"    integer
);
create index "billing_checkouts_org_idx" on "billing_checkouts" ("org_id");
