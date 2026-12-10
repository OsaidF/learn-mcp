// Loads each company's sales policies and product descriptions, with their
// embeddings, into that company's own database (book lessons 19.13 and 19.15).
//
//   npm run embed                          every company in policies/
//   npm run embed -- --company osaid       one company (its folder name)
//   npm run embed -- --database shared     skip the tier lookup (CI, which has no D1)
//
// For each company folder in policies/:
// 1. Read documents.json, the company's own list of which documents COUNT.
//    Only those are loaded; the others are reported as skipped and never
//    reach the database, so no search can find them (lesson 19.15).
// 2. Split each document into one passage per numbered rule, keeping its line
//    (src/policy/split.ts, the same splitter as the add_policy_document tool).
// 3. Embed every passage and product description, BEFORE opening a database
//    transaction, so no connection is held while the model works.
// 4. In ONE transaction, as the connector role (stockroom_app) with the
//    company set, exactly as the Worker does: replace each document and its
//    passages (the same query as the add_policy_document tool), remove
//    documents this folder loaded before but no longer counts, and write the
//    product descriptions. Documents an admin added with add_policy_document
//    are left alone. Row-level security checks every row written, so a
//    mistake can't put one company's passages under another. Any failure
//    rolls the whole company back.
//
// Settings, from .env (or the environment, which wins):
//   POLICY_ORG_<FOLDER>  the company's org ID, e.g. POLICY_ORG_OSAID. A folder
//                        without one is skipped.
//   EMBEDDINGS           "workers-ai" (bge-m3, the default) or "test" (the
//                        offline stand-in, for CI and tests).
//   CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN, for "workers-ai": an API
//                        token with Workers AI Read and Edit.
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE  the shared
//                        database, as the connector (step-18-dev locally).
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_<NAME>  each
//                        enterprise company's own database, as the connector.
//
// Which database a company uses comes from its tier in the tenants catalog
// (the environment's remote auth D1, AUTH_DB_NAME in its env file), as the Worker's tenant router does.
// To load production, set the connection strings to the production branches
// for this one command.
//
// Re-running is safe: each run replaces what the last one loaded.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { replacePolicyDocument } from "../src/db/policy-documents.ts";
import { type Embedder, toSqlVector } from "../src/embeddings/embeddings.ts";
import { sha256Hex, splitPolicy } from "../src/policy/split.ts";
import { asCompany, bindingFor, chooseEmbedder, fail, option, orgIdFor } from "./lib/companies.ts";

const POLICIES = join(import.meta.dirname, "..", "policies");
const LOADED_BY = "npm run embed";

// ---- What a company folder holds -------------------------------------------

const DocumentList = z.object({
  company: z.string().min(1),
  documents: z
    .array(
      z.object({
        document_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
        file: z.string().regex(/^[a-z0-9][a-z0-9-]*\.md$/),
        counts: z.boolean(),
        reason: z.string().optional(),
      }),
    )
    .min(1),
});
const ProductDescriptions = z.record(z.string().min(1), z.string().min(1).max(1000));

// ---- One company ---------------------------------------------------------------

type Loaded = { documents: number; passages: number; products: number; unmatched: string[]; removed: string[] };

async function loadCompany(folder: string, orgId: string, embedder: Embedder): Promise<void> {
  const dir = join(POLICIES, folder);
  const list = DocumentList.parse(JSON.parse(await readFile(join(dir, "documents.json"), "utf8")));
  console.log(`\n== ${list.company} (${folder}), database ${bindingFor(orgId)}, model ${embedder.model}`);

  // 1. Only the documents the company says count.
  for (const doc of list.documents.filter((d) => !d.counts)) {
    console.log(`   not loaded (the company says it doesn't count): ${doc.file}${doc.reason ? `: ${doc.reason}` : ""}`);
  }
  const counted = list.documents.filter((d) => d.counts);

  // 2. One passage per rule.
  const documents = await Promise.all(
    counted.map(async (doc) => {
      const split = splitPolicy(await readFile(join(dir, doc.file), "utf8"));
      return { ...doc, file: `policies/${folder}/${doc.file}`, title: split.title, passages: split.passages };
    }),
  );
  const descriptions = Object.entries(ProductDescriptions.parse(JSON.parse(await readFile(join(dir, "products.json"), "utf8"))));

  // 3. Embed everything first, outside any transaction.
  const passageTexts = documents.flatMap((doc) => doc.passages.map((p) => p.content));
  const vectors = await embedder.embed([...passageTexts, ...descriptions.map(([, text]) => text)]);

  // 4. Write it all in one transaction, as the connector, with the company set:
  //    the same shape as the Worker's forTenant, and the Worker's own queries.
  const loaded: Loaded = { documents: 0, passages: 0, products: 0, unmatched: [], removed: [] };
  await asCompany(orgId, "write", async (tx) => {
    // Documents this folder loaded before that the company no longer counts
    // (or no longer has) go, with their passages. Only this folder's own: a
    // document an admin added with add_policy_document has another file.
    const removed = await tx.queryForCompany(
      `delete from policy_documents
        where org_id = $1 and file like $3 and not (document_id = any($2::text[]))
        returning document_id`,
      [documents.map((d) => d.document_id), `policies/${folder}/%`],
    );
    loaded.removed = removed.map((r) => String(r.document_id));

    let next = 0;
    for (const doc of documents) {
      // Each passage's vector, taken in order before anything is awaited.
      const embedded = doc.passages.map((p) => ({ ...p, embedding: vectors[next++]! }));
      // Replace the document: its old passages go with it (on delete cascade).
      await replacePolicyDocument(tx, {
        documentId: doc.document_id,
        title: doc.title,
        file: doc.file,
        updatedBy: LOADED_BY,
        model: embedder.model,
        passages: await Promise.all(embedded.map(async (p) => ({ ...p, contentSha256: await sha256Hex(p.content) }))),
      });
      loaded.passages += doc.passages.length;
      loaded.documents++;
    }

    // Product descriptions, matched by name within this company only.
    for (const [name, description] of descriptions) {
      const vector = vectors[next++]!;
      const updated = await tx.queryForCompany(
        `update products
            set description = $3, description_sha256 = $4,
                description_embedding = $5::vector, description_embedding_model = $6
          where org_id = $1 and name = $2
          returning product_id`,
        [name, description, await sha256Hex(description), toSqlVector(vector), embedder.model],
      );
      if (updated.length === 1) loaded.products++;
      else loaded.unmatched.push(name);
    }
  });

  for (const doc of documents) {
    console.log(`   loaded ${doc.file}: "${doc.title}", ${doc.passages.length} passages (lines ${doc.passages.map((p) => p.line).join(", ")})`);
  }
  if (loaded.removed.length > 0) console.log(`   removed documents no longer listed: ${loaded.removed.join(", ")}`);
  console.log(
    `   product descriptions: ${loaded.products} written` +
      (loaded.unmatched.length > 0 ? `, ${loaded.unmatched.length} with no product of that name in this company's catalog` : ""),
  );
  console.log(`   total: ${loaded.documents} documents, ${loaded.passages} passages`);
}

// ---- Every company -------------------------------------------------------------

const only = option("company");
const folders = (await readdir(POLICIES, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
if (only && !folders.includes(only)) fail(`No folder policies/${only}. Companies: ${folders.join(", ")}.`);

const embedder = chooseEmbedder();
let done = 0;
for (const folder of only ? [only] : folders) {
  const orgId = orgIdFor(folder);
  if (!orgId) {
    console.log(`\n== ${folder}: skipped, no POLICY_ORG_${folder.toUpperCase().replace(/-/g, "_")} set`);
    continue;
  }
  try {
    await loadCompany(folder, orgId, embedder);
    done++;
  } catch (error) {
    fail(`   ${folder} failed and nothing was changed for it: ${error instanceof Error ? error.message : String(error)}`);
  }
}
console.log(`\nLoaded ${done} compan${done === 1 ? "y" : "ies"}.`);
