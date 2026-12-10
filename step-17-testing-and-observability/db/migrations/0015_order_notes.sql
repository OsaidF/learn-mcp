-- 0015: order notes (step 16).
--
-- A short free-text note on an order ("leave at the back door", "rush"), set
-- by create_order or a bulk import. A note is typed by a person or comes from
-- a CSV file, so it is DATA, never instructions: list_orders returns it
-- marked as untrusted, and no code ever acts on what it says.
--
-- Additive only: older steps' code, which never names the column, keeps
-- working on a database that has it. The check repeats the tool's limits
-- (src/tools/text.ts), so a note written some other way can't be longer, or
-- carry line breaks and control characters that could hide text.

alter table public.orders
  add column if not exists note text
    check (note is null or (char_length(note) between 1 and 500 and note !~ '[\x01-\x1f\x7f]'));
