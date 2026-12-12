import { escapeHtml } from "../auth/pages";
import { METER_LABELS, Meter, PLANS, type PlanId } from "./plans";

// The two public billing pages (step 20). Static HTML, no script, no form and
// no card field: paying happens only on Stripe's own pages, which change_plan
// links to. These pages just say what each plan includes, and where to go
// back to after Stripe.

function page(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Stockroom Inventory</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 46rem; margin: 3rem auto; padding: 0 1rem; color: #1f2328; }
  h1 { font-size: 1.4rem; } table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  th, td { border-bottom: 1px solid #d1d9e0; padding: .5rem; text-align: left; } td.n { text-align: right; }
  .muted { color: #59636e; font-size: .9rem; }
</style>
</head>
<body>
${body}
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // No script at all, and no other site may frame the page.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      "Cache-Control": "public, max-age=300",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** GET /plans: what each plan includes, from the same PLANS the server enforces. */
export function plansPage(): Response {
  const plans: PlanId[] = ["free", "pro", "team"];
  const cell = (n: number) => `<td class="n">${n.toLocaleString("en-US")}</td>`;
  const rows = [
    `<tr><th>Price</th>${plans.map((p) => `<td class="n">${PLANS[p].priceUsd === 0 ? "Free" : `$${PLANS[p].priceUsd}/month`}</td>`).join("")}</tr>`,
    ...Meter.options.map((m) => `<tr><th>${escapeHtml(capitalize(METER_LABELS[m]))} per month</th>${plans.map((p) => cell(PLANS[p].limits[m])).join("")}</tr>`),
    `<tr><th>People in the company</th>${plans.map((p) => cell(PLANS[p].members)).join("")}</tr>`,
  ].join("\n");
  return page(
    "Plans",
    `<h1>Stockroom Inventory: plans</h1>
<table>
<tr><th></th>${plans.map((p) => `<th class="n">${escapeHtml(PLANS[p].name)}</th>`).join("")}</tr>
${rows}
</table>
<p>Usage is counted for the whole company and resets at 00:00 UTC on the 1st of each month. Seeing your plan
(<code>get_my_plan</code>), your identity and your companies is always free.</p>
<p><strong>To upgrade:</strong> the company's owner asks the assistant to change the plan (<code>change_plan</code>). It gives a
link to Stripe's secure page; you pay there, never in the chat. The new plan applies as soon as Stripe confirms it.</p>
<p class="muted">This is a learning project: payments run in Stripe test mode, and no real card is ever charged.</p>`,
  );
}

const DONE: Record<string, { title: string; text: string }> = {
  paid: { title: "Payment received", text: "Thank you. Stripe is confirming your payment; your new plan applies within a minute. Go back to your chat and ask to see your plan." },
  canceled: { title: "No change made", text: "You left Stripe's page before paying, so nothing was charged and your plan is unchanged. Go back to your chat." },
  portal: { title: "Billing updated", text: "Any change you made on Stripe's page applies as soon as Stripe confirms it. Go back to your chat and ask to see your plan." },
};

/** GET /billing/done: where Stripe sends the user back to. Says nothing about any company: it can't know who is looking. */
export function billingDonePage(request: Request): Response {
  const result = new URL(request.url).searchParams.get("result") ?? "";
  const done = DONE[result] ?? DONE.portal!;
  return page(done.title, `<h1>${escapeHtml(done.title)}</h1>\n<p>${escapeHtml(done.text)}</p>\n<p class="muted"><a href="/plans">See the plans</a></p>`);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
