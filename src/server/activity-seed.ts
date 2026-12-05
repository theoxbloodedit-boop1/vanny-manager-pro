import { sql } from "drizzle-orm";
import type { TenantDb } from "../db/tenant";
import { activities, categories } from "../db/schema/catalog";
import { activityLog } from "../db/schema/sections";
import { SECTOR_TEMPLATES, type Sector } from "../lib/catalog-templates";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { assertCanAddActivity } from "./plan-limits";

/**
 * Create an activity (métier) with the default categories of its sector.
 * Shared by « Créer une activité » (catalogue) and « Créer une succursale »
 * (0024), so both paths seed exactly the same thing. Caller has already
 * authorized `categories.manage` inside the same tenant transaction.
 */
export async function insertActivityWithCategories(
  db: TenantDb,
  args: { orgId: string; userId: string; sector: Sector; name?: string | undefined; withDefaultCategories?: boolean | undefined },
): Promise<{ id: string; name: string; sector: Sector; createdCategories: number }> {
  const tpl = SECTOR_TEMPLATES[args.sector];
  const name = args.name ?? tpl.label;
  const dup = await db
    .select({ id: activities.id })
    .from(activities)
    .where(sql`lower(${activities.name}) = lower(${name})`)
    .limit(1);
  if (dup.length > 0) throw new ApiError(409, "ACTIVITY_EXISTS", "Une activité porte déjà ce nom.");
  // Pricing: Solo = 1 activité, Duo = 2, Illimité = no limit (not during the trial).
  await assertCanAddActivity(db, args.orgId);
  const [{ n }] = (await db.select({ n: sql<number>`count(*)::int` }).from(activities)) as [{ n: number }];
  const id = uuidv7();
  await db.insert(activities).values({ id, orgId: args.orgId, sector: args.sector, name, sortOrder: Number(n) });
  let createdCategories = 0;
  if (args.withDefaultCategories !== false) {
    for (const [i, catName] of tpl.defaultCategories.entries()) {
      const res = await db
        .insert(categories)
        .values({ id: uuidv7(), orgId: args.orgId, activityId: id, name: catName, sortOrder: i })
        .onConflictDoNothing()
        .returning({ id: categories.id });
      createdCategories += res.length;
    }
  }
  await db.insert(activityLog).values({
    orgId: args.orgId,
    actorId: args.userId,
    action: "Activité créée",
    detail: { activityId: id, sector: args.sector, name },
  });
  return { id, name, sector: args.sector, createdCategories };
}
