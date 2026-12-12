import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/names";
import type { CompanyUsage } from "./company-usage";

/**
 * The company's own CompanyUsage object: the ONLY way code reaches one.
 *
 * The name is org:<orgId> (tenantObjectName with scope "company"), from the
 * verified tenant context, or from a background job's envelope, whose company
 * the job's handler has already re-checked. Never from tool input: a name
 * from an argument would let a caller spend, or read, another company's
 * allowance just by typing its ID.
 */
export function companyUsage(company: Pick<TenantContext, "orgId">): DurableObjectStub<CompanyUsage> {
  return env.COMPANY_USAGE.getByName(tenantObjectName(company, "company"));
}
