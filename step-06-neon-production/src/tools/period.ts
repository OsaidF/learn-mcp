import { z } from "zod";
import { toolError, type ToolErrorResult } from "./errors";

// The optional date range the sales tools share, described once for the model.

export const StartDate = z.iso.date().optional().describe("First day to include, YYYY-MM-DD. Leave out for the first order.");
export const EndDate = z.iso.date().optional().describe("Last day to include, YYYY-MM-DD. Leave out for the latest order.");

/** A recoverable error when the period ends before it starts, or null when it is fine. */
export function checkPeriod(startDate: string | undefined, endDate: string | undefined): ToolErrorResult | null {
  if (startDate && endDate && startDate > endDate) {
    return toolError(`start_date (${startDate}) is after end_date (${endDate}). Swap them or widen the period.`);
  }
  return null;
}

/** "(2026-01-01 to 2026-03-31)", "(all time)" and so on, for the text a tool returns. */
export function describePeriod(startDate: string | undefined, endDate: string | undefined): string {
  if (!startDate && !endDate) return "(all time)";
  return `(${startDate ?? "first order"} to ${endDate ?? "latest order"})`;
}
