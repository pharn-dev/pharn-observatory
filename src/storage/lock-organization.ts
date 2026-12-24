import { eq } from "drizzle-orm";
import type { OrganizationId } from "../domain/organization-id.js";
import type { Handle } from "./database.js";
import { organizations } from "./schema/organizations.js";

/**
 * Holds the organization's row until the transaction ends, so that those that call this run one after the other. Each
 * batch of the purge (`purge_expired_errors`) takes the same lock. The statements after it see what the one before
 * committed. A row that only refers to the organization does not wait.
 */
export async function lockOrganization(handle: Pick<Handle, "select">, organizationId: OrganizationId): Promise<void> {
  await handle
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .for("no key update");
}
