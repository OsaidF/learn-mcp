-- 0005: the company's event log and the index of webhook subscriptions, for
-- the Events extra (src/events/): stock.low, po.approved and delivery.received.
-- The subscriptions' URLs and secrets never come here: they stay in each
-- user's UserState Durable Object. This index only lets the queue find a
-- company's subscribers.

create table public.events (
  org_id      text not null check (org_id <> ''),
  -- The company's own event counter: 1, 2, 3... A cursor is a position in it.
  -- Assigned as max + 1 while holding the company's event lock
  -- (src/events/log.ts), so numbers commit in order and a poller that has seen
  -- n can never miss a row that commits later with a smaller number. Per
  -- company, so a cursor says nothing about how busy other companies are.
  seq         bigint not null check (seq > 0),
  -- Stable for one happening (src/events/catalog.ts, eventIdFor), so emitting
  -- it twice writes one row, and a client can drop a second delivery.
  event_id    text not null check (event_id ~ '^evt_[0-9a-f]{32}$'),
  name        text not null check (name in ('stock.low', 'po.approved', 'delivery.received')),
  occurred_at timestamptz not null default now(),
  -- The payload, checked by its Zod schema before it is written. Small by design.
  data        jsonb not null check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 4096),
  primary key (org_id, seq),
  unique (org_id, event_id)
);

create index events_by_name on public.events (org_id, name, seq);
create index events_by_age on public.events (org_id, occurred_at);

create table public.event_subscriptions (
  org_id          text not null check (org_id <> ''),
  -- sub_ + 32 hex: a hash of (company, user, callback URL, event, arguments).
  subscription_id text not null check (subscription_id ~ '^sub_[0-9a-f]{32}$'),
  -- Whose subscription it is (a user ID from the verified token). Delivery
  -- re-checks that this user is still a member before every send.
  user_id         text not null check (user_id <> ''),
  name            text not null check (name in ('stock.low', 'po.approved', 'delivery.received')),
  -- The subscription's filters, so the queue skips users who don't want an event.
  arguments       jsonb not null default '{}' check (jsonb_typeof(arguments) = 'object'),
  -- When it lapses unless the client refreshes it (events/subscribe again).
  expires_at      timestamptz not null,
  primary key (org_id, subscription_id)
);

create index event_subscriptions_by_event on public.event_subscriptions (org_id, name, expires_at);
create index event_subscriptions_by_user on public.event_subscriptions (org_id, user_id);

alter table public.events enable row level security;
alter table public.events force  row level security;
create policy tenant_isolation on public.events for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

alter table public.event_subscriptions enable row level security;
alter table public.event_subscriptions force  row level security;
create policy tenant_isolation on public.event_subscriptions for all to stockroom_app
  using      (org_id = current_setting('app.tenant_id', true))
  with check (org_id = current_setting('app.tenant_id', true));

-- Events are never edited, only added and (after 30 days) pruned.
grant select, insert, delete on public.events to stockroom_app;
grant select, insert, update, delete on public.event_subscriptions to stockroom_app;
revoke truncate on public.events, public.event_subscriptions from public, stockroom_app, current_user;
