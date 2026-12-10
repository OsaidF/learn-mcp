# Environments: dev, staging and production

The CI/CD pipeline that tests, stages and releases into these environments is described in [CI-CD.md](CI-CD.md), and each release follows [RELEASE.md](RELEASE.md).

Step 18 runs the sales server in three isolated environments. Each one has its own Worker, secrets, auth database, Neon branch, Hyperdrive config, KV namespace, queues, Workflow and Durable Object namespace. A test run or a staging deploy can never touch a real company's data, and no tenant data, settings or signing keys are shared between environments.

| | dev | staging | production |
|---|---|---|---|
| What it's for | Writing code, `npm test` | Trying a release with test accounts, running the evals | Real companies |
| Runs | `npm run dev` on your machine (never deployed) | `npm run deploy:staging` | `npm run deploy:production` |
| Worker | `learn-mcp-step-18-dev` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| URL | `http://localhost:8787` | `https://learn-mcp-step-18-staging.<subdomain>.workers.dev` | `https://learn-mcp-step-18.<subdomain>.workers.dev` |
| Config | top level of `wrangler.jsonc` | `env.staging` | `env.production` |
| Settings file | `.env` | `.env.staging` | `.env.production` |
| Secrets | `.dev.vars` | `wrangler secret … --env staging` | `wrangler secret … --env production` |
| Auth D1 | local copy (`.wrangler/state`) | `learn-mcp-step-18-staging-auth` (starts empty) | `learn-mcp-step-18-auth` (copied from step 17) |
| Neon branch (learn-mcp-3) | `step-18-dev` (demo company) | `step-18-staging` (demo and eval companies) | `step-18` (your companies) |
| Hyperdrive | none: a direct connection from `.env` | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Retailer database (enterprise tier) | retailer `dev` branch | retailer `step-18-staging`, Hyperdrive `learn-mcp-step-18-staging-tenant-retailer` | retailer `step-16`, Hyperdrive `learn-mcp-step-16-tenant-retailer` (see below) |
| KV | local | `learn-mcp-step-18-staging-tenant-kv` | `learn-mcp-step-18-tenant-kv` |
| Queues | local | `learn-mcp-step-18-staging-order-imports`, `learn-mcp-step-18-staging-events`, each with a `-dlq` | `learn-mcp-step-18-order-imports`, `learn-mcp-step-18-events`, each with a `-dlq` |
| Workflow | local | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Durable Object `UserState` | local | its own namespace (one per Worker) | its own namespace |

## Rules that keep the environments apart

- **Wrangler doesn't inherit bindings.** Vars, secrets, triggers and every binding (D1, KV, Hyperdrive, queues, Durable Objects, Workflows, AI) are repeated in each `env` block on purpose. Only `main`, `compatibility_date`, `rules`, `alias`, `workers_dev` and observability are inherited from the top level.
- **Dev never names a production resource.** The top level of `wrangler.jsonc` uses staging's IDs, and the scripts fall back to staging (`scripts/lib/target.ts`). A stray `--remote` command from dev reaches staging, not production. Touching production always needs an explicit `:production` script.
- **No bare deploy.** There is no `npm run deploy`. Wrangler also warns if you run `wrangler deploy` without `--env`.
- **One queue, one consumer.** That's why each environment has its own queues. The `queue()` handler routes a batch by the end of its queue name (`src/queues.ts`), so the same code serves every environment.
- **Separate secrets per environment.** Better Auth encrypts its signing keys with `BETTER_AUTH_SECRET`, so each environment's auth database only works with that environment's secret. Never copy a secret from one environment to another.
- **Real companies live only in production.** In dev and staging, `POLICY_ORG_OSAID` is the migrations' `demo-company`. The staging eval company is copied from it by `npm run evals:setup`.

## Everyday commands

| Task | dev | staging | production |
|---|---|---|---|
| Neon migrations | `npm run db:migrate` | `npm run db:migrate:staging` | `npm run db:migrate:production` |
| Every tenant database | `npm run db:migrate:all` | `npm run db:migrate:all:staging` | `npm run db:migrate:all:production` |
| Auth D1 migrations | `npx wrangler d1 migrations apply learn-mcp-step-18-staging-auth --local` | `npm run d1:migrate:staging` | `npm run d1:migrate:production` |
| Deploy | — | `npm run deploy:staging` | `npm run deploy:production` |
| Check secrets are set | — | `npm run secrets:check:staging` | `npm run secrets:check:production` |
| Move a company between tiers | `npm run tenant:set-tier -- …` | `npm run tenant:set-tier:staging -- … --remote` | `npm run tenant:set-tier:production -- … --remote` |
| Live logs | terminal | `npx wrangler tail --env staging` | `npx wrangler tail --env production` |

Release order: migrate staging, deploy staging, test it, then migrate production and deploy production. Every migration is additive, so the old code keeps working during the gap.

There is deliberately no `db:connector-login:production`. Running it would give `stockroom_app` a new password and break production's Hyperdrive until that config is updated too.

## Secrets

Each deployed environment has its own random `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`. To set or rotate one:

```powershell
npx wrangler secret put BETTER_AUTH_SECRET --env staging
```

Rotating `BETTER_AUTH_SECRET` signs everyone out, and Claude and ChatGPT have to connect again. The first deploy of an environment can upload both at once with `npm run deploy:<env> -- --secrets-file <file>`; delete the file afterwards. Local values live in `.dev.vars`, and `.dev.vars.example` shows the shape. The Anthropic key for the evals never goes to any Worker.

## Known limit: production's retailer database

The Cloudflare account allows 10 Hyperdrive configs, and it's full. Production's enterprise retailer therefore still uses step 16's retailer Hyperdrive (retailer branch `step-16`), shared with steps 16 and 17. Retailer branch `step-18` is ready. Once a slot is free:

1. `npx wrangler hyperdrive create learn-mcp-step-18-tenant-retailer --caching-disabled --connection-string="<CONNECTOR_DIRECT_URL of retailer step-18>"`
2. Put its ID in `env.production` (`TENANT_DB_RETAILER`), and the retailer `step-18` URLs in `.env.production`.
3. Copy any retailer rows written since the branch was made, then `npm run deploy:production`.

## Adding a custom domain later

Each environment uses its `workers.dev` URL today. To serve production on, say, `mcp.example.com`, first add the domain as a zone on the same Cloudflare account. Then, in `env.production`:

```jsonc
"routes": [{ "pattern": "mcp.example.com", "custom_domain": true }],
"vars": { "BETTER_AUTH_URL": "https://mcp.example.com", "EMBEDDINGS": "workers-ai" }
```

Then deploy. Tokens are issued for the URL in `BETTER_AUTH_URL`, so Claude and ChatGPT must be reconnected to the new URL. Do the same for staging with, for example, `staging-mcp.example.com`.
