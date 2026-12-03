import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name, for example \"Asia/Karachi\", \"Europe/London\" or " +
        "\"America/New_York\". Leave it out to get the time in UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  localTime: z.string().describe("The current date and time in that zone, readable by a person."),
  utcOffset: z.string().describe("The zone's offset from UTC right now, for example \"GMT+05:00\"."),
  isoUtc: z.string().describe("The same instant as an ISO 8601 timestamp in UTC."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in UTC or in one IANA time zone. " +
        "Use this when the user asks what time or date it is somewhere. " +
        "Pass a city-based zone name such as \"Asia/Karachi\", not an abbreviation such as \"PKT\".",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone = "UTC" }) => {
      // Intl throws a RangeError for an unknown zone. Turn that into a clear,
      // recoverable tool error so the model can retry with a valid name.
      let localFormat: Intl.DateTimeFormat;
      let offsetFormat: Intl.DateTimeFormat;
      try {
        localFormat = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
        offsetFormat = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          timeZoneName: "longOffset",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `"${timezone}" is not a valid IANA time zone. ` +
                "Use a name like \"Asia/Karachi\" or \"Europe/London\", or leave timezone out for UTC.",
            },
          ],
        };
      }

      const now = new Date();
      const offsetPart = offsetFormat.formatToParts(now).find((part) => part.type === "timeZoneName");
      const output = {
        timezone: localFormat.resolvedOptions().timeZone,
        localTime: localFormat.format(now),
        utcOffset: offsetPart?.value ?? "GMT",
        isoUtc: now.toISOString(),
      };

      return {
        content: [{ type: "text", text: `It is ${output.localTime} (${output.timezone}).` }],
        structuredContent: output,
      };
    },
  );
}
