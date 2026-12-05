// Used only by the Better Auth CLI to write the D1 schema; the Worker never
// imports this file. Better Auth works out its tables from the plugins, so this
// lists every plugin that adds tables or columns, with the same options the
// Worker's auth config will use. If you add or change a plugin there, change it
// here too and generate a new numbered migration:
//
//   npx auth generate --config auth.schema.ts --output migrations/000N_<what-changed>.sql
//
// The CLI compares the plugins against a database. We hand it an empty,
// in-memory SQLite database (D1 is SQLite), so it writes the complete schema.
// For a later change, edit the generated SQL down to just the new tables or
// columns before saving it as the next migration. Wrangler applies the files.
import { DatabaseSync } from "node:sqlite";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";

export const auth = betterAuth({
  database: new DatabaseSync(":memory:"),
  // Placeholders: nothing is served from this file, so the URLs are only
  // here because the plugins require them.
  baseURL: "http://localhost:8787",
  secret: "schema-generation-only-not-a-real-secret",
  emailAndPassword: { enabled: true },
  // Rate-limit counters live in D1 (a rateLimit table), so limits hold across
  // every copy of the Worker.
  rateLimit: { enabled: true, storage: "database" },
  disabledPaths: ["/token"],
  plugins: [
    // Signs access tokens as JWTs and stores the signing keys (jwks table).
    jwt({ disableSettingJwtHeader: true }),
    // The OAuth server for MCP clients: OAuth clients, tokens and consents.
    mcp({
      loginPage: "/sign-in",
      consentPage: "/consent",
      resource: "http://localhost:8787/mcp",
    }),
    // Client ID Metadata Documents. The fetch is never called while generating
    // the schema; the Worker passes its own Workers-safe transport.
    cimd({
      metadataProfile: "mcp-2026-07-28",
      fetchClientMetadataResource: () => {
        throw new Error("Not used when generating the schema.");
      },
    }),
    // Companies (tenants), members and roles, plus session.activeOrganizationId.
    organization(),
  ],
});
