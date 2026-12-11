// A small CSV reader (RFC 4180): commas, "quoted fields", "" for a quote inside
// one, and line breaks inside quotes; LF or CRLF line ends. Enough for an order
// export from a spreadsheet, with no new dependency to review.

/** Thrown for text that isn't valid CSV. The message says where and how to fix it. */
export class CsvError extends Error {}

/** Splits CSV text into rows of fields. Blank lines are skipped. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let line = 1;
  // A UTF-8 byte-order mark, which Excel adds, is not part of the first header.
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  const endRow = () => {
    row.push(field);
    field = "";
    // A line with nothing on it is not a row.
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };

  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
    } else if (ch === '"') {
      if (field !== "") throw new CsvError(`Line ${line}: a quote may only start a field. Put the whole field in quotes, with "" for a quote inside it.`);
      quoted = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      endRow();
      line++;
    } else {
      field += ch;
    }
  }
  if (quoted) throw new CsvError(`A quoted field that starts on or before line ${line} is never closed. Close it with a ".`);
  if (field !== "" || row.length > 0) endRow();
  return rows;
}
