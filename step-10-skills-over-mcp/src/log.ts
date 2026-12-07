/**
 * What of an error may go to the logs: its kind, Postgres error code and
 * message. Not the whole error object: pg's errors carry `detail`, `where`
 * and sometimes the query parameters, which can quote row values such as
 * "Key (org_id, email)=(..., buyer@...) already exists". Logs are read by
 * people and tools outside any one company, so rows stay out (book lesson 19.10).
 */
export function describeForLog(error: unknown): { name: string; code?: string; message: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return { name: error.name, code: typeof code === "string" ? code : undefined, message: error.message };
  }
  return { name: "unknown", message: String(error) };
}
