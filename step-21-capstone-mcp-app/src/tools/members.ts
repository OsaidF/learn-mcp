import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { getOrgAdapter } from "better-auth/plugins";
import { z } from "zod";
import { getAuth, listMemberships, ORGANIZATION_OPTIONS } from "../auth/auth";
import { getTenant, hasRole } from "../tenant/context";
import { roleRequired, toolError, withStorageErrors } from "./errors";
import { checkWriteLimit } from "./rate-limit";
import { ConfirmationFields, confirmBeforeActing } from "../confirm/confirmation";
import { planAndUsage } from "../billing/enforce";
import { effectivePlan, PLANS, plansPageUrl } from "../billing/plans";

// The company's people, through Better Auth's organization plugin.
//
// The plugin's HTTP endpoints for inviting and removing need a browser
// session (a sign-in cookie). /mcp has an OAuth access token instead, so these
// tools use the plugin's own data layer (getOrgAdapter, a public export, the
// same code its endpoints call) and do the permission check themselves: the
// company always comes from the token, and the CURRENT role from D1 decides.
//
// No tool here takes a company or user ID. A person is named by email, looked
// up inside the caller's own company only.

const Email = z.email().max(254).describe("The person's email address.");

// The roles an invitation can give. A company has one owner (whoever created
// it); handing over ownership is not something the assistant does.
const InviteRole = z.enum(["staff", "manager"]);

async function authContext() {
  // The same object Better Auth's own endpoints get. Its type carries our
  // exact options, which TypeScript can't match to getOrgAdapter's plain
  // AuthContext parameter, so it is cast (safe: it's that object at run time).
  return (await getAuth(env).$context) as unknown as Parameters<typeof getOrgAdapter>[0];
}

async function orgAdapter() {
  return getOrgAdapter(await authContext(), ORGANIZATION_OPTIONS);
}

export function registerCompanyMemberTools(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and which one this connection is for. " +
        "This connection always works in one company; no tool can switch it. To work in another company, the user " +
        "disconnects and connects this app again, and chooses that company when signing in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(
          z.object({
            name: z.string().describe("The company's name."),
            role: z.string().describe("The user's role there: owner, manager or staff."),
            current: z.boolean().describe("True for the company this connection is for."),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) =>
      withStorageErrors("list_my_companies", "Try again in a moment.", async () => {
        const tenant = getTenant(ctx);
        // Only the caller's own memberships, by the verified user ID. Company
        // IDs are left out: nothing can use them, since no tool accepts one.
        const companies = (await listMemberships(env.AUTH_DB, tenant.userId)).map((m) => ({
          name: m.organizationName,
          role: m.role,
          current: m.organizationId === tenant.orgId,
        }));
        const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
        const others = companies.length > 1;
        return {
          content: [
            {
              type: "text" as const,
              text:
                `${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n` +
                (others
                  ? "This connection stays with the current company. To work in another, disconnect and connect this app again, and choose it when signing in."
                  : "This is the only company the user belongs to."),
            },
          ],
          structuredContent: { companies },
        };
      }),
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member (owner only)",
      description:
        "Invite someone by email to join the company this connection is for, as staff or as a manager. Only the company's " +
        "owner may use this. Returns a private invitation link: give it to the user to send to that person. They open it, " +
        "sign in or create an account with that same email, and accept. The link works for 7 days. Inviting the same email " +
        "again with the same role returns the same link. A MANAGER can approve and cancel purchase orders (spending the " +
        "company's money) and change products, suppliers and the playbook, so inviting one first asks the user to confirm " +
        "by typing the person's email (see confirmation_token).",
      inputSchema: z.object({
        email: Email,
        role: InviteRole.default("staff").describe("Their role once they join: staff (default) or manager."),
        ...ConfirmationFields,
      }),
      outputSchema: z.object({
        email: z.string(),
        role: InviteRole,
        invitation_link: z.string().describe("The private link to send to the invited person. Anyone with it can see the company's name."),
        expires_at: z.string().describe("When the link stops working, as an ISO 8601 timestamp."),
      }),
      // Creates an invitation (additive). Repeating it returns the same one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const { email, role } = input;
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("invite_member", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "owner")) return roleRequired("owner", tenant.role, "invite members");

      return withStorageErrors("invite_member", "No invitation was sent. Try again in a moment.", async () => {
        const address = email.toLowerCase();
        const org = await orgAdapter();
        if (await org.findMemberByEmail({ email: address, organizationId: tenant.orgId })) {
          return toolError(`${address} is already a member of this company. Nothing was sent.`);
        }

        // Step 20: the plan's member limit. People already in the company plus
        // live invitations to OTHER addresses (one to this address is reused or
        // replaced below, so it doesn't take a second seat).
        const { snapshot } = await planAndUsage(tenant);
        const plan = PLANS[effectivePlan(snapshot)];
        const members = await org.countMembers({ organizationId: tenant.orgId });
        const pending = (await org.findPendingInvitations({ organizationId: tenant.orgId })).filter((i) => i.email.toLowerCase() !== address);
        if (members + pending.length >= plan.members) {
          return toolError(
            `Plan limit reached: the ${plan.name} plan allows ${plan.members} people in the company, and it has ${members} ` +
              `member${members === 1 ? "" : "s"} and ${pending.length} pending invitation${pending.length === 1 ? "" : "s"}. ` +
              `No invitation was sent. The owner can upgrade by asking you to change the plan (change_plan), or see the plans at ` +
              `${plansPageUrl(env.BETTER_AUTH_URL)}. Removing a member also frees a place.`,
          );
        }

        // A new MANAGER can approve purchase orders (spend money) and change
        // products, suppliers and the playbook: the user confirms that
        // themselves (src/confirm/confirmation.ts). Staff are invited without
        // asking: staff can't do anything a manager can't undo.
        if (role === "manager") {
          const gate = await confirmBeforeActing(ctx, {
            tool: "invite_member",
            args: input,
            summary: `This will invite ${address} to join this company as a MANAGER: they could approve and cancel purchase orders, and change products, suppliers and the company playbook.`,
            word: address,
          });
          if (gate) return gate;
        }

        // Reuse a live invitation for the same role; replace one for another role.
        let invitation = null;
        for (const pending of await org.findPendingInvitation({ email: address, organizationId: tenant.orgId })) {
          if (pending.role === role && !invitation) invitation = pending;
          else await org.updateInvitation({ invitationId: pending.id, status: "canceled" });
        }
        if (!invitation) {
          // The inviter, as Better Auth records it (the verified caller).
          const inviter = await (await authContext()).internalAdapter.findUserById(tenant.userId);
          if (!inviter) throw new Error("the signed-in user's record is missing");
          invitation = await org.createInvitation({
            invitation: { email: address, role, organizationId: tenant.orgId, teamIds: [] },
            user: inviter,
          });
        }

        const output = {
          email: address,
          role,
          invitation_link: `${env.BETTER_AUTH_URL}/invite?id=${encodeURIComponent(invitation.id)}`,
          expires_at: new Date(invitation.expiresAt).toISOString(),
        };
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Invitation for ${address} as ${role}. Send them this private link: ${output.invitation_link} ` +
                `(it works until ${output.expires_at}). They must sign in or sign up with ${address} to accept.`,
            },
          ],
          structuredContent: output,
        };
      });
    },
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member (owner only)",
      description:
        "Remove a person, by email, from the company this connection is for. They lose access to the company's data on " +
        "their very next request, and their connections for this company are signed out. Only the company's owner may use " +
        "this, and the owner can't remove themselves. It first asks the user to confirm by typing the person's email " +
        "(a form, or a second call with confirmation_token).",
      inputSchema: z.object({ email: Email, ...ConfirmationFields }),
      outputSchema: z.object({ email: z.string(), removed: z.literal(true) }),
      // Takes away someone's access (not additive). Removing someone already
      // removed changes nothing more.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) => {
      const { email } = input;
      // First, before any other check: the user's write rate limit (src/tools/rate-limit.ts).
      const limited = await checkWriteLimit("remove_member", ctx);
      if (limited) return limited;
      const tenant = getTenant(ctx);
      if (!hasRole(tenant, "owner")) return roleRequired("owner", tenant.role, "remove members");

      return withStorageErrors("remove_member", "Nothing was changed. Try again in a moment.", async () => {
        const address = email.toLowerCase();
        const org = await orgAdapter();
        // Only this company is searched, so someone in another company looks
        // exactly like someone who doesn't exist (lesson 19.10).
        const member = await org.findMemberByEmail({ email: address, organizationId: tenant.orgId });
        if (!member) return toolError(`${address} isn't a member of this company. Nothing was changed.`);
        // The caller is the owner, so refusing self-removal means a company
        // can never be left without its owner.
        if (member.userId === tenant.userId) {
          return toolError("The owner can't remove themselves from the company. Nothing was changed.");
        }

        // Only now, knowing exactly who would be removed: ask the user to confirm.
        const gate = await confirmBeforeActing(ctx, {
          tool: "remove_member",
          args: input,
          summary: `This will remove ${address} from this company. They lose access to its data at once, and their connections for this company are signed out.`,
          word: address,
        });
        if (gate) return gate;

        await org.deleteMember({ memberId: member.id, organizationId: tenant.orgId, userId: member.userId });

        // Their membership is gone, so /mcp refuses their next request anyway
        // (src/tenant/context.ts). Also end what Better Auth would otherwise
        // keep issuing for this company: refresh tokens (it doesn't re-check
        // membership on refresh), stored access tokens, consents, and this
        // company as the active one in their sign-in sessions (field guide F9).
        await env.AUTH_DB.batch([
          env.AUTH_DB.prepare(`delete from oauthRefreshToken where userId = ? and referenceId = ?`).bind(member.userId, tenant.orgId),
          env.AUTH_DB.prepare(`delete from oauthAccessToken where userId = ? and referenceId = ?`).bind(member.userId, tenant.orgId),
          env.AUTH_DB.prepare(`delete from oauthConsent where userId = ? and referenceId = ?`).bind(member.userId, tenant.orgId),
          env.AUTH_DB.prepare(`update session set activeOrganizationId = null where userId = ? and activeOrganizationId = ?`).bind(
            member.userId,
            tenant.orgId,
          ),
        ]);

        return {
          content: [{ type: "text" as const, text: `Removed ${address} from this company. Their access ends on their next request.` }],
          structuredContent: { email: address, removed: true as const },
        };
      });
    },
  );
}
