# Environments: dev, staging and production

The CI/CD pipeline that tests, stages and releases into these environments is described in [CI-CD.md](CI-CD.md), and each release follows [RELEASE.md](RELEASE.md).

Stockroom Inventory runs in three isolated environments. Each one has its own Worker, secrets, auth database, Neon branches, Hyperdrive configs, KV namespace, queues and Durable Object namespaces. A test run or a staging deploy can never touch a real company's data, and no tenant data, settings or signing keys are shared between environments. Everything is on the Cloudflare account `fd149a21…` and the Neon organization `org-lucky-rain-73582394`.

| | dev | staging | production |
|---|---|---|---|
| What it's for | Writing code, `npm test` | Trying a release with the eval accounts, running the evals | Real companies |
| Runs | `npm run dev` on your machine (never deployed) | `npm run deploy:staging` | `npm run deploy:production` |
| Worker | `learn-mcp-step-21-dev` | `learn-mcp-step-21-staging` | `learn-mcp-step-21` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-21-staging.osaidfarooqui99.workers.dev` | `https://learn-mcp-step-21.osaidfarooqui99.workers.dev` |
| Config | top level of `wrangler.jsonc` | `env.staging` | `env.production` |
| Settings file | `.env` | `.env.staging` | `.env.production` |
| Secrets | `.dev.vars` | `wrangler secret … --env staging` | `wrangler secret … --env production` |
| Auth D1 | local copy (`.wrangler/state`) | `learn-mcp-step-21-staging-auth` | `learn-mcp-step-21-auth` |
| Shared Neon database (project `stockroom-inventory`) | `dev` branch (test companies) | `staging` branch (the eval company) | `main` branch (real companies) |
| Hyperdrive, shared (caching off) | none: a direct connection from `.env` | `85efb224…` | `10045a30…` |
| Harbor's database (enterprise tier, project `stockroom-inventory-harbor`) | Harbor `dev` branch | Harbor `staging` branch, Hyperdrive `learn-mcp-step-21-staging-tenant-harbor` | Harbor `main` branch, Hyperdrive `learn-mcp-step-21-tenant-harbor` |
| KV `TENANT_KV` | local | `learn-mcp-step-21-staging-tenant-kv` | `learn-mcp-step-21-tenant-kv` |
| Queues | local | `learn-mcp-step-21-staging-imports`, `learn-mcp-step-21-staging-events`, each with a `-dlq` | `learn-mcp-step-21-imports`, `learn-mcp-step-21-events`, each with a `-dlq` |
| Durable Objects `UserState`, `CompanyUsage` | local | their own namespaces (one per Worker) | their own namespaces |
| Stripe | test mode (`.dev.vars`) | test mode | test mode, until Stockroom goes live |

## Rules that keep the environments apart

- **Wrangler doesn't inherit bindings.** Vars, secrets, triggers and every binding (D1, KV, Hyperdrive, queues, Durable Objects) are repeated in each `env` block on purpose. Only `main`, `compatibility_date`, `rules`, `alias`, `workers_dev` and observability are inherited from the top level.
- **Dev never names a production resource.** The top level of `wrangler.jsonc` uses staging's IDs, and the scripts fall back to staging (`scripts/lib/target.ts`). A stray `--remote` command from dev reaches staging, not production. Touching production always needs an explicit `:production` script.
- **No bare deploy.** There is no `npm run deploy`. Wrangler also warns if you run `wrangler deploy` without `--env`.
- **One queue, one consumer.** That's why each environment has its own queues. The `queue()` handler routes a batch by the end of its queue name (`src/queues.ts`), so the same code serves every environment.
- **Separate secrets per environment.** Better Auth encrypts its signing keys with `BETTER_AUTH_SECRET`, so each environment's auth database only works with that environment's secret. Never copy one environment's `BETTER_AUTH_SECRET` or `CONFIRMATION_KEY` to another. (The Stripe test key is the same Stripe account in both, which is fine in test mode.)
- **Real companies live only in production.** Staging holds only the "Stockroom Eval" company made by `npm run evals:setup`, and any companies made while testing.

## Everyday commands

| Task | dev | staging | production |
|---|---|---|---|
| Neon migrations, shared database | `npm run db:migrate` | `npm run db:migrate:staging` | `npm run db:migrate:production` |
| Every tenant database (shared and dedicated) | `npm run db:migrate:all` | `npm run db:migrate:all:staging` | `npm run db:migrate:all:production` |
| Auth D1 migrations | `npx wrangler d1 migrations apply learn-mcp-step-21-staging-auth --local` | `npm run d1:migrate:staging` | `npm run d1:migrate:production` |
| Deploy | — | `npm run deploy:staging` | `npm run deploy:production` |
| Smoke check | — | `npm run smoke:staging` | `npm run smoke:production` |
| Check secrets are set | — | `npm run secrets:check:staging` | `npm run secrets:check:production` |
| Sample data for a company | `npm run db:seed -- <org> northwind` | `npm run db:seed:staging -- <org> northwind` | `npm run db:seed:production -- <org> northwind` (reviewers' company only) |
| Move a company between tiers | `npm run tenant:set-tier -- …` | `npm run tenant:set-tier:staging -- … --remote` | `npm run tenant:set-tier:production -- … --remote` |
| Eval accounts | — | `npm run evals:setup`, `npm run evals:reset` | `npm run evals:setup:production` (accounts kept in `.env.evals.production`) |
| Live logs | terminal | `npx wrangler tail --env staging` | `npx wrangler tail --env production` |

Release order: migrate staging, deploy staging, test it, then migrate production and deploy production. Every migration is additive, so the old code keeps working during the gap.

There is deliberately no `db:connector-login:production`. Running it would give `stockroom_app` a new password and break production's Hyperdrive until that config is updated too (SECURITY.md, section 8).

## Secrets

Each deployed environment has its own random `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`, plus `STRIPE_SECRET_KEY` (test mode) and `STRIPE_WEBHOOK_SECRET`. `wrangler.jsonc` lists all four under `secrets.required`, so a deploy without them fails. To set or rotate one:

```powershell
npx wrangler secret put BETTER_AUTH_SECRET --env staging
```

Rotating `BETTER_AUTH_SECRET` signs everyone out, and Claude and ChatGPT have to connect again. Local values live in `.dev.vars`, and `.dev.vars.example` shows the shape. The Anthropic key for the evals never goes to any Worker.

**Stripe webhook.** Each environment needs its own webhook endpoint in the Stripe dashboard (test mode → Developers → Webhooks → Add endpoint), pointed at `<environment URL>/stripe/webhook`, sending `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.updated` and `customer.subscription.deleted`. Put that endpoint's signing secret into the environment with `npx wrangler secret put STRIPE_WEBHOOK_SECRET --env <staging|production>`. Both environments have one (created 2026-12-12 in test mode). If an endpoint is ever replaced, set the new secret at once: until then every webhook is refused (`stripe webhook: bad signature` in the logs) and paid plans never apply.

## Adding a custom domain later

Each environment uses its `workers.dev` URL today. To serve production on, say, `mcp.example.com`, first add the domain as a zone on the same Cloudflare account. Then, in `env.production`:

```jsonc
"routes": [{ "pattern": "mcp.example.com", "custom_domain": true }],
"vars": { "BETTER_AUTH_URL": "https://mcp.example.com" }
```

Then deploy, and move the Stripe webhook endpoint to the new URL. Tokens are issued for the URL in `BETTER_AUTH_URL`, so Claude and ChatGPT must be reconnected to the new URL. Do the same for staging with, for example, `staging-mcp.example.com`.
