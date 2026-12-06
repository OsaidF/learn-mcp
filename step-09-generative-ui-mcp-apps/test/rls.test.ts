import { describe, expect, it } from "vitest";
import { asConnector, asOwnerRolledBack, attempt, hasDatabase, ownerRows } from "./db";

// The database's own guarantees, checked straight from Postgres's catalog and
// by trying things as the connector role (stockroom_app). These hold no
// matter what the Worker's code does (book lessons 19.8 to 19.10).

const CONNECTOR = "stockroom_app";

// Every table in public and staging with an org_id column holds company rows.
// Found from the catalog, not listed by hand, so a table added later without
// row-level security fails these tests.
async function companyTables(): Promise<string[]> {
  const rows = await ownerRows(
    `select c.table_schema || '.' || c.table_name as "table"
       from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema in ('public', 'staging') and c.column_name = 'org_id' and t.table_type = 'BASE TABLE'
      order by 1`,
  );
  return rows.map((r) => String(r.table));
}

describe.skipIf(!hasDatabase)("row-level security", () => {
  it("covers all thirteen company tables", async () => {
    expect(await companyTables()).toEqual([
      "public.categories",
      "public.company_settings",
      "public.customers",
      "public.order_items",
      "public.orders",
      "public.policy_documents",
      "public.policy_passages",
      "public.products",
      "staging.flat_sales",
      "staging.order_lines_2nf",
      "staging.orders_2nf",
      "staging.products_2nf",
      "staging.sales_1nf",
    ]);
  });

  it("is enabled and forced on every company table", async () => {
    const rows = await ownerRows(
      `select n.nspname || '.' || c.relname as "table", c.relrowsecurity as enabled, c.relforcerowsecurity as forced
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname || '.' || c.relname = any($1::text[])
        order by 1`,
      [await companyTables()],
    );
    for (const row of rows) expect(row, String(row.table)).toMatchObject({ enabled: true, forced: true });
  });

  it("has one policy per table, for the connector only, checking the company on reads and writes", async () => {
    const policies = await ownerRows(
      `select schemaname || '.' || tablename as "table", cmd, roles::text[] as roles, qual, with_check
         from pg_policies where schemaname in ('public', 'staging') order by 1`,
    );
    expect(policies.map((p) => p.table)).toEqual(await companyTables());
    const company = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect(p.roles, String(p.table)).toEqual([CONNECTOR]);
      expect(p.qual, String(p.table)).toBe(company);
      if (String(p.table).startsWith("public.")) {
        // Business tables: the connector writes them, so writes are checked too.
        expect(p, String(p.table)).toMatchObject({ cmd: "ALL", with_check: company });
      } else {
        // Staging tables: read-only for the connector.
        expect(p, String(p.table)).toMatchObject({ cmd: "SELECT", with_check: null });
      }
    }
  });

  it("fails closed: with no company set, every table is empty and nothing can be written", async () => {
    const tables = await companyTables();
    await asConnector(null, async (client) => {
      for (const table of tables) {
        const { rows } = await client.query(`select count(*)::int as n from ${table}`);
        expect(rows[0].n, table).toBe(0);
      }
      const code = await attempt(client, () => client.query("insert into categories (org_id, name) values ('demo-company', 'Sneaky')"));
      expect(code).toBe("42501"); // new row violates row-level security policy
    });
  });

  it("stays closed on a reused connection after an earlier company's transaction ended", async () => {
    // What a pooled connection looks like to the next request: the setting
    // from the last transaction is gone, and current_setting returns ''.
    await asConnector(null, async (client) => {
      await client.query("select set_config('app.tenant_id', 'demo-company', true)");
      expect((await client.query("select count(*)::int as n from orders")).rows[0].n).toBeGreaterThan(0);
      await client.query("commit");
      await client.query("begin");
      const { rows } = await client.query("select current_setting('app.tenant_id', true) as setting, (select count(*)::int from orders) as n");
      expect(rows[0]).toEqual({ setting: "", n: 0 });
    });
  });
});

describe.skipIf(!hasDatabase)("what row-level security doesn't cover (lesson 19.10)", () => {
  it("the connector role has no way around the policies", async () => {
    const [role] = await ownerRows(
      `select rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb, rolreplication,
              (select count(*)::int from pg_auth_members where member = r.oid) as memberships
         from pg_roles r where rolname = $1`,
      [CONNECTOR],
    );
    expect(role).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolinherit: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      memberships: 0,
    });
  });

  it("the company is in every key, so a key clash can't reveal another company's rows", async () => {
    const keys = await ownerRows(
      `select conrelid::regclass::text as "table", pg_get_constraintdef(oid) as definition
         from pg_constraint
        where contype in ('p', 'u') and conrelid::regclass::text <> 'schema_migrations'
          and connamespace in ('public'::regnamespace, 'staging'::regnamespace)`,
    );
    expect(keys.length).toBeGreaterThan(0);
    // Every key starts with org_id. company_settings has one row per company,
    // so its key is org_id alone.
    for (const key of keys) expect(key.definition, String(key.table)).toMatch(/^(PRIMARY KEY|UNIQUE) \(org_id[,)]/);
  });

  it("neither role may TRUNCATE (it ignores row-level security)", async () => {
    const tables = await companyTables();
    // One connection per role, each table tried behind a savepoint, all rolled back.
    const asApp = await asConnector("demo-company", async (client) => {
      const codes: Record<string, string> = {};
      for (const table of tables) codes[table] = await attempt(client, () => client.query(`truncate ${table}`));
      return codes;
    });
    const asOwner = await asOwnerRolledBack(async (client) => {
      const codes: Record<string, string> = {};
      for (const table of tables) codes[table] = await attempt(client, () => client.query(`truncate ${table}`));
      return codes;
    });
    const refused = Object.fromEntries(tables.map((t) => [t, "42501"]));
    expect(asApp).toEqual(refused);
    expect(asOwner).toEqual(refused);
  });

  it("the connector can't change the schema or read the migration ledger", async () => {
    await asConnector("demo-company", async (client) => {
      expect(await attempt(client, () => client.query("create table public.sneaky (a int)"))).toBe("42501");
      expect(await attempt(client, () => client.query("create table staging.sneaky (a int)"))).toBe("42501");
      expect(await attempt(client, () => client.query("alter table orders disable row level security"))).toBe("42501");
      expect(await attempt(client, () => client.query("drop policy tenant_isolation on orders"))).toBe("42501");
      expect(await attempt(client, () => client.query("select * from schema_migrations"))).toBe("42501");
      expect(await attempt(client, () => client.query("insert into staging.flat_sales (org_id) values ('demo-company')"))).toBe("42501");
    });
  });

  it("the connector can't reach a SECURITY DEFINER function, an owner's-rights view or a materialized view", async () => {
    await asConnector("demo-company", async (client) => {
      // Functions that run with their owner's rights, which the connector may call.
      const definers = await client.query(
        `select n.nspname || '.' || p.proname as fn
           from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where p.prosecdef and has_function_privilege(p.oid, 'execute')`,
      );
      expect(definers.rows).toEqual([]);
      // Views it can read that don't run as the caller, and any materialized view.
      const views = await client.query(
        `select n.nspname || '.' || c.relname as view, c.relkind
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not in ('pg_catalog', 'information_schema')
            and ((c.relkind = 'v' and not coalesce('security_invoker=true' = any(c.reloptions), false)) or c.relkind = 'm')
            and has_table_privilege(c.oid, 'select')`,
      );
      expect(views.rows).toEqual([]);
    });
  });

  it("new functions the owner creates are not callable by everyone by default", async () => {
    // The owner's global default for functions (defaclnamespace 0 = every schema).
    const defaults = await ownerRows(
      `select d.defaclacl::text as acl
         from pg_default_acl d
        where d.defaclrole = current_user::regrole and d.defaclnamespace = 0 and d.defaclobjtype = 'f'`,
    );
    expect(defaults).toHaveLength(1);
    // The ACL lists who may execute; PUBLIC appears with no name, as "=X/...". It must not.
    expect(String(defaults[0]?.acl)).not.toMatch(/[{,]=X/);
  });
});
