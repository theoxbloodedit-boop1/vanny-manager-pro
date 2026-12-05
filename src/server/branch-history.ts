import type { TenantDb } from "../db/tenant";
import { branchAccessHistory } from "../db/schema/branch-ops";
import { uuidv7 } from "../lib/uuid";

export type AssignmentAction = "assigned" | "updated" | "suspended" | "reactivated" | "revoked";

/** Append one line to the immutable assignment history (0024). */
export async function writeAssignmentHistory(
  db: TenantDb,
  row: {
    orgId: string;
    branchId: string;
    branchName?: string | null | undefined;
    userId: string;
    action: AssignmentAction;
    role?: string | null | undefined;
    jobTitle?: string | null | undefined;
    detail?: Record<string, unknown> | undefined;
    actorId: string;
  },
): Promise<void> {
  await db.insert(branchAccessHistory).values({
    id: uuidv7(),
    orgId: row.orgId,
    branchId: row.branchId,
    branchName: row.branchName ?? null,
    userId: row.userId,
    action: row.action,
    role: row.role ?? null,
    jobTitle: row.jobTitle ?? null,
    detail: row.detail ?? {},
    actorId: row.actorId,
  });
}
