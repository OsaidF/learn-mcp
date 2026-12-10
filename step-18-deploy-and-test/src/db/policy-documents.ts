import { toSqlVector } from "../embeddings/embeddings.ts";
import type { Tx } from "./tenant";

/**
 * Replaces one policy document, and all its passages, for the company in this
 * transaction. Used by the add_policy_document tool and by npm run embed, so
 * both write a document the same way.
 *
 * Call it inside forTenant(tenant, "write", ...), or the loader's own
 * transaction with the company set: deleting the old version and inserting
 * the new one commit together or not at all, so a search never sees half a
 * document, or the old and new versions mixed. Deleting the document removes
 * its old passages too (on delete cascade, migration 0008).
 *
 * Imports nothing Worker-only, so the Node scripts can use it.
 */

/** Most documents one company may hold: keeps a company's searchable text, and its cost, bounded. */
export const MAX_DOCUMENTS_PER_COMPANY = 50;

export type EmbeddedPassage = { line: number; content: string; contentSha256: string; embedding: number[] };

export type NewDocument = {
  documentId: string;
  title: string;
  /** Where a person can find the document to check a citation. */
  file: string;
  /** A user ID from the verified token, or the loader script's name. */
  updatedBy: string;
  model: string;
  passages: EmbeddedPassage[];
};

export type Replaced = { replaced: boolean; previousPassages: number };

/** How many documents the company holds, not counting this one: for MAX_DOCUMENTS_PER_COMPANY. */
export async function otherDocumentCount(tx: Tx, documentId: string): Promise<number> {
  const [row] = await tx.queryForCompany("select count(*)::int as n from policy_documents where org_id = $1 and document_id <> $2", [documentId]);
  return Number(row?.n ?? 0);
}

/** How many rules the company's current version of this document has: 0 if it doesn't exist yet. */
export async function existingRuleCount(tx: Tx, documentId: string): Promise<number> {
  const [row] = await tx.queryForCompany("select count(*)::int as n from policy_passages where org_id = $1 and document_id = $2", [documentId]);
  return Number(row?.n ?? 0);
}

export async function replacePolicyDocument(tx: Tx, doc: NewDocument): Promise<Replaced> {
  const [previous] = await tx.queryForCompany(
    "select count(*)::int as n from policy_passages where org_id = $1 and document_id = $2",
    [doc.documentId],
  );
  const deleted = await tx.queryForCompany(
    "delete from policy_documents where org_id = $1 and document_id = $2 returning document_id",
    [doc.documentId],
  );
  await tx.queryForCompany(
    "insert into policy_documents (org_id, document_id, title, file, updated_by) values ($1, $2, $3, $4, $5)",
    [doc.documentId, doc.title, doc.file, doc.updatedBy],
  );
  // One insert for all passages: unnest turns the arrays into rows.
  await tx.queryForCompany(
    `insert into policy_passages (org_id, document_id, line, content, content_sha256, embedding, embedding_model)
     select $1, $2, p.line, p.content, p.sha, p.embedding::vector, $3
       from unnest($4::int[], $5::text[], $6::text[], $7::text[]) as p (line, content, sha, embedding)`,
    [
      doc.documentId,
      doc.model,
      doc.passages.map((p) => p.line),
      doc.passages.map((p) => p.content),
      doc.passages.map((p) => p.contentSha256),
      doc.passages.map((p) => toSqlVector(p.embedding)),
    ],
  );
  return { replaced: deleted.length > 0, previousPassages: Number(previous?.n ?? 0) };
}
