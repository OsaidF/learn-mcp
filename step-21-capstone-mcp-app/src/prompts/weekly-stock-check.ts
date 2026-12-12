import type { McpServer } from "@modelcontextprotocol/server";

// The one prompt (the resources extra, step 3). A prompt is chosen by the
// USER, usually from a slash menu, not by the model. It only builds a message:
// it reads nothing and changes nothing. The model then does the work with the
// inventory tools.
//
// The procedure itself lives in the weekly-reorder-review skill (step 10),
// which the model loads on its own when a task needs it. This prompt is the
// user's one-click way to start it, and it names get_reorder_playbook for apps
// that don't load skills, so it works everywhere. It holds no company data, so
// it is the same for every company.

export function registerWeeklyStockCheck(server: McpServer): void {
  server.registerPrompt(
    "weekly_stock_check",
    {
      title: "Weekly stock check",
      description: "Run this week's reorder review: what's low or late, what to order from whom under your company's playbook, and drafts for the orders you agree to.",
    },
    () => ({
      description: "This week's reorder review",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              "Run our weekly stock check.",
              "",
              "Follow the weekly-reorder-review skill if you have it. If you don't, call get_reorder_playbook first and follow the steps it returns.",
              "Show me what is low and anything late, then the orders you suggest per supplier under our playbook.",
              "Don't create any purchase order until I say which ones, and don't approve anything.",
            ].join("\n"),
          },
        },
      ],
    }),
  );
}
