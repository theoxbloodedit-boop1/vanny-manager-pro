import { eq } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { organizations } from "../db/schema/org";
import { activityLog } from "../db/schema/sections";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";

const timezoneBody = z.object({ timezone: z.string().min(1).max(64).refine((value) => {
  try { new Intl.DateTimeFormat("en-US", { timeZone: value }); return true; } catch { return false; }
}, "Fuseau horaire IANA invalide.") });

export async function updateOrganizationTimezone(headers: Headers, raw: unknown) {
  const { timezone } = timezoneBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "org.settings.manage" });
    await db.update(organizations).set({ timezone, updatedAt: new Date() }).where(eq(organizations.id, orgId));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Fuseau horaire de l’entreprise modifié", detail: { timezone } });
    return { ok: true, timezone };
  });
}
