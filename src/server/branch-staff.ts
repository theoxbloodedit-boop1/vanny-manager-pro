import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import * as z from "zod";
import { getAuthDb } from "../auth/db";
import { withTenantDb } from "../db/tenant";
import { branches, branchAccess, organizations } from "../db/schema/org";
import { members, users } from "../db/schema/auth";
import { memberControls } from "../db/schema/team";
import { activities } from "../db/schema/catalog";
import { branchAccessHistory, branchActivities, stockTransfers } from "../db/schema/branch-ops";
import { cashSessions } from "../db/schema/cash";
import { customers, sales } from "../db/schema/sales";
import { activityLog } from "../db/schema/sections";
import { calendarPeriodStart } from "../lib/calendar";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize, authorizeBranchScope } from "./rbac/authorize";
import {
  DELEGABLE_PERMISSIONS,
  ROLE_LABELS,
  ROLES,
  assignmentPermissions,
  isDelegable,
  isOrgWideRole,
  parseRoleList,
  type Role,
} from "./rbac/permissions";
import { writeAssignmentHistory } from "./branch-history";
import { uuidv7 } from "../lib/uuid";

/**
 * 0024 — « Gestionnaire des succursales et du personnel ».
 *
 * ONE account per person, SEVERAL assignments (one per branch). Each
 * assignment = branch + role in that branch + job title + extra / removed
 * rights + status (active | suspended). Every change is written to the
 * immutable `branch_access_history`.
 *
 * Only Owner / Admin (`branches.manage`) administer assignments: a branch
 * manager can never administer another branch (nor his own staff rights).
 */

const assignableRoles = ROLES.filter((r) => r !== "owner") as [Role, ...Role[]];
const delegable = z.array(z.string().refine(isDelegable, "Droit non délégable")).max(DELEGABLE_PERMISSIONS.length);

const upsertBody = z
  .object({
    userId: z.string().min(1).max(100),
    branchId: z.string().uuid(),
    role: z.enum(assignableRoles),
    jobTitle: z.string().trim().max(60).nullable().optional(),
    grants: delegable.optional(),
    denies: delegable.optional(),
  })
  .strict();

async function loadTarget(db: Parameters<Parameters<typeof withTenantDb>[1]>[0], targetUserId: string) {
  const [m] = await db.select({ role: members.role }).from(members).where(eq(members.userId, targetUserId)).limit(1);
  if (!m) throw new ApiError(400, "NOT_A_MEMBER", "Cet utilisateur n’est pas membre de l’organisation");
  if (isOrgWideRole(m.role)) {
    throw new ApiError(
      400,
      "ORG_WIDE_MEMBER",
      "Le propriétaire et les administrateurs ont déjà accès à toutes les succursales.",
    );
  }
  return m;
}

async function loadBranch(db: Parameters<Parameters<typeof withTenantDb>[1]>[0], branchId: string) {
  const [b] = await db.select({ id: branches.id, name: branches.name }).from(branches).where(eq(branches.id, branchId)).limit(1);
  if (!b) throw new ApiError(400, "INVALID_BRANCH", "Succursale introuvable");
  return b;
}

/** Create or change the assignment of one person in one branch. */
export async function upsertAssignment(headers: Headers, raw: unknown) {
  const body = upsertBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    await loadTarget(db, body.userId);
    const branch = await loadBranch(db, body.branchId);
    const grants = [...new Set(body.grants ?? [])];
    const denies = [...new Set(body.denies ?? [])].filter((d) => !grants.includes(d));
    const [existing] = await db
      .select()
      .from(branchAccess)
      .where(and(eq(branchAccess.branchId, body.branchId), eq(branchAccess.userId, body.userId)))
      .limit(1);
    const jobTitle = body.jobTitle === undefined ? (existing?.jobTitle ?? null) : body.jobTitle || null;
    if (existing) {
      await db
        .update(branchAccess)
        .set({ role: body.role, jobTitle, permissionGrants: grants, permissionDenies: denies, updatedBy: userId, updatedAt: new Date() })
        .where(eq(branchAccess.id, existing.id));
      await writeAssignmentHistory(db, {
        orgId,
        branchId: branch.id,
        branchName: branch.name,
        userId: body.userId,
        action: "updated",
        role: body.role,
        jobTitle,
        detail: { before: { role: existing.role, grants: existing.permissionGrants, denies: existing.permissionDenies }, grants, denies },
        actorId: userId,
      });
    } else {
      await db.insert(branchAccess).values({
        id: uuidv7(),
        orgId,
        branchId: branch.id,
        userId: body.userId,
        grantedBy: userId,
        role: body.role,
        jobTitle,
        permissionGrants: grants,
        permissionDenies: denies,
        updatedBy: userId,
      });
      await writeAssignmentHistory(db, { orgId, branchId: branch.id, branchName: branch.name, userId: body.userId, action: "assigned", role: body.role, jobTitle, detail: { grants, denies }, actorId: userId });
    }
    await db.insert(activityLog).values({ orgId, actorId: userId, action: existing ? "Affectation modifiée" : "Affectation créée", detail: { userId: body.userId, branchId: branch.id, branch: branch.name, role: body.role } });
    return { ok: true, created: !existing };
  });
}

const statusBody = z
  .object({
    userId: z.string().min(1).max(100),
    branchId: z.string().uuid(),
    status: z.enum(["active", "suspended"]),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

/** Suspend / reactivate ONE assignment. Takes effect on the very next request. */
export async function setAssignmentStatus(headers: Headers, raw: unknown) {
  const body = statusBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    await loadTarget(db, body.userId);
    const branch = await loadBranch(db, body.branchId);
    const [a] = await db
      .select({ id: branchAccess.id, status: branchAccess.status, role: branchAccess.role, jobTitle: branchAccess.jobTitle })
      .from(branchAccess)
      .where(and(eq(branchAccess.branchId, body.branchId), eq(branchAccess.userId, body.userId)))
      .limit(1);
    if (!a) throw new ApiError(404, "NOT_FOUND", "Cette personne n’est pas affectée à cette succursale.");
    if (a.status === body.status) return { ok: true, changed: false };
    await db.update(branchAccess).set({ status: body.status, updatedBy: userId, updatedAt: new Date() }).where(eq(branchAccess.id, a.id));
    await writeAssignmentHistory(db, {
      orgId,
      branchId: branch.id,
      branchName: branch.name,
      userId: body.userId,
      action: body.status === "suspended" ? "suspended" : "reactivated",
      role: a.role,
      jobTitle: a.jobTitle,
      detail: body.reason ? { reason: body.reason } : {},
      actorId: userId,
    });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: body.status === "suspended" ? "Affectation suspendue" : "Affectation réactivée", detail: { userId: body.userId, branchId: branch.id, branch: branch.name, reason: body.reason ?? null } });
    return { ok: true, changed: true };
  });
}

async function namesOf(ids: string[]): Promise<Map<string, { name: string; email: string }>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  // `user` is a platform table: read it with the auth pool, never the tenant role.
  const rows = await getAuthDb().select({ id: users.id, name: users.name, email: users.email }).from(users).where(inArray(users.id, uniq));
  return new Map(rows.map((r) => [r.id, { name: r.name, email: r.email }]));
}

/** Everything the Owner screen needs: people × branches × assignments. */
export async function staffDirectory(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const data = await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    const branchRows = await db
      .select({ id: branches.id, name: branches.name, code: branches.code, isActive: branches.isActive, primaryActivityId: branches.primaryActivityId })
      .from(branches)
      .orderBy(branches.createdAt);
    const acts = await db
      .select({ branchId: branchActivities.branchId, name: activities.name, sector: activities.sector })
      .from(branchActivities)
      .innerJoin(activities, eq(branchActivities.activityId, activities.id));
    const memberRows = await db
      .select({ userId: members.userId, role: members.role, status: memberControls.status, grants: memberControls.permissionGrants, denies: memberControls.permissionDenies })
      .from(members)
      .leftJoin(memberControls, eq(memberControls.memberId, members.id));
    const access = await db.select().from(branchAccess);
    return { branchRows, acts, memberRows, access };
  });
  const names = await namesOf(data.memberRows.map((m) => m.userId));
  return {
    roles: assignableRoles.map((r) => ({ code: r, label: ROLE_LABELS[r] })),
    delegable: DELEGABLE_PERMISSIONS,
    branches: data.branchRows.map((b) => ({
      ...b,
      activities: data.acts.filter((a) => a.branchId === b.id).map((a) => ({ name: a.name, sector: a.sector })),
    })),
    people: data.memberRows
      .map((m) => {
        const orgWide = isOrgWideRole(m.role);
        const mainRole = (parseRoleList(m.role)[0] ?? "seller") as Role;
        return {
          userId: m.userId,
          name: names.get(m.userId)?.name ?? "—",
          email: names.get(m.userId)?.email ?? "",
          mainRole,
          mainRoleLabel: ROLE_LABELS[mainRole],
          orgWide,
          personStatus: parseRoleList(m.role).includes("owner") ? "active" : (m.status ?? "active"),
          assignments: data.access
            .filter((a) => a.userId === m.userId)
            .map((a) => {
              const role = (a.role ?? mainRole) as Role;
              return {
                branchId: a.branchId,
                role,
                roleLabel: ROLE_LABELS[role] ?? role,
                inheritedRole: a.role === null,
                jobTitle: a.jobTitle,
                grants: a.permissionGrants,
                denies: a.permissionDenies,
                status: a.status,
                updatedAt: a.updatedAt,
                permissions: [...assignmentPermissions(m.role, { grants: m.grants, denies: m.denies }, { role: a.role, grants: a.permissionGrants, denies: a.permissionDenies })],
              };
            }),
        };
      })
      .sort((a, b) => Number(b.orgWide) - Number(a.orgWide) || a.name.localeCompare(b.name, "fr")),
  };
}

/** Immutable assignment history (newest first). Optional filters userId / branchId. */
export async function assignmentHistory(headers: Headers, query: URLSearchParams) {
  const { userId, orgId } = await requireActiveOrg(headers);
  const who = query.get("userId");
  const where = query.get("branchId");
  if (where && !/^[0-9a-f-]{36}$/i.test(where)) throw new ApiError(400, "INVALID_BRANCH", "Succursale introuvable");
  const rows = await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    const conds = [
      ...(who ? [eq(branchAccessHistory.userId, who)] : []),
      ...(where ? [eq(branchAccessHistory.branchId, where)] : []),
    ];
    return db
      .select()
      .from(branchAccessHistory)
      .where(conds.length ? and(...conds) : undefined)
      .orderBy(desc(branchAccessHistory.createdAt))
      .limit(200);
  });
  const names = await namesOf(rows.flatMap((r) => [r.userId, r.actorId]));
  return rows.map((r) => ({
    ...r,
    userName: names.get(r.userId)?.name ?? "—",
    actorName: names.get(r.actorId)?.name ?? "—",
    roleLabel: r.role ? (ROLE_LABELS[r.role as Role] ?? r.role) : null,
  }));
}

/**
 * Owner Command Center — one card per branch the caller may see, with
 * today / month sales (USD and CDF NEVER mixed), open cash sessions, staff,
 * receivables and transfers in transit. Periods use the org's timezone.
 */
export async function commandCenter(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const scope = await authorizeBranchScope(db, { userId, permission: "reports.view" });
    const [org] = await db.select({ timezone: organizations.timezone }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    const tz = org?.timezone ?? "Africa/Kinshasa";
    const dayStart = calendarPeriodStart("day", tz) ?? new Date(0);
    const monthStart = calendarPeriodStart("month", tz) ?? new Date(0);
    const inScope = <T>(col: T) => (scope.branchIds ? [inArray(col as never, scope.branchIds)] : []);

    const branchRows = await db
      .select({ id: branches.id, name: branches.name, code: branches.code, isActive: branches.isActive, address: branches.address })
      .from(branches)
      .where(scope.branchIds ? inArray(branches.id, scope.branchIds) : undefined)
      .orderBy(branches.createdAt);
    const acts = await db
      .select({ branchId: branchActivities.branchId, name: activities.name, sector: activities.sector })
      .from(branchActivities)
      .innerJoin(activities, eq(branchActivities.activityId, activities.id));
    const salesRows = await db
      .select({
        branchId: sales.branchId,
        currency: sales.currency,
        today: sql<number>`coalesce(sum(case when ${sales.createdAt} >= ${dayStart} then ${sales.totalMinor} - ${sales.discountMinor} else 0 end), 0)::bigint`,
        todayCount: sql<number>`sum(case when ${sales.createdAt} >= ${dayStart} then 1 else 0 end)::int`,
        month: sql<number>`coalesce(sum(${sales.totalMinor} - ${sales.discountMinor}), 0)::bigint`,
      })
      .from(sales)
      .where(and(eq(sales.status, "completed"), gte(sales.createdAt, monthStart), ...inScope(sales.branchId)))
      .groupBy(sales.branchId, sales.currency);
    const openCash = await db
      .select({ branchId: cashSessions.branchId, n: sql<number>`count(*)::int` })
      .from(cashSessions)
      .where(and(eq(cashSessions.status, "open"), ...inScope(cashSessions.branchId)))
      .groupBy(cashSessions.branchId);
    const staff = await db
      .select({ branchId: branchAccess.branchId, status: branchAccess.status, n: sql<number>`count(*)::int` })
      .from(branchAccess)
      .groupBy(branchAccess.branchId, branchAccess.status);
    const credit = await db
      .select({
        branchId: customers.branchId,
        USD: sql<number>`coalesce(sum(${customers.creditUsdMinor}), 0)::bigint`,
        CDF: sql<number>`coalesce(sum(${customers.creditCdfMinor}), 0)::bigint`,
      })
      .from(customers)
      .groupBy(customers.branchId);
    const transit = await db
      .select({ from: stockTransfers.fromBranchId, to: stockTransfers.toBranchId })
      .from(stockTransfers)
      .where(eq(stockTransfers.status, "in_transit"));

    const n = (v: unknown) => Number(v ?? 0);
    const cards = branchRows.map((b) => {
      const s = salesRows.filter((r) => r.branchId === b.id);
      const by = (cur: "USD" | "CDF") => s.find((r) => r.currency === cur);
      const c = credit.find((r) => r.branchId === b.id);
      return {
        ...b,
        activities: acts.filter((a) => a.branchId === b.id).map((a) => ({ name: a.name, sector: a.sector })),
        today: { USD: n(by("USD")?.today), CDF: n(by("CDF")?.today), count: s.reduce((t, r) => t + n(r.todayCount), 0) },
        month: { USD: n(by("USD")?.month), CDF: n(by("CDF")?.month) },
        openCashSessions: n(openCash.find((r) => r.branchId === b.id)?.n),
        staffActive: n(staff.find((r) => r.branchId === b.id && r.status === "active")?.n),
        staffSuspended: n(staff.find((r) => r.branchId === b.id && r.status === "suspended")?.n),
        receivables: { USD: n(c?.USD), CDF: n(c?.CDF) },
        transfersOut: transit.filter((t) => t.from === b.id).length,
        transfersIn: transit.filter((t) => t.to === b.id).length,
      };
    });
    const total = (k: "today" | "month", cur: "USD" | "CDF") => cards.reduce((t, c) => t + c[k][cur], 0);
    return {
      timezone: tz,
      orgWide: scope.orgWide,
      totals: {
        today: { USD: total("today", "USD"), CDF: total("today", "CDF") },
        month: { USD: total("month", "USD"), CDF: total("month", "CDF") },
        branches: cards.length,
        activeBranches: cards.filter((c) => c.isActive).length,
        openCashSessions: cards.reduce((t, c) => t + c.openCashSessions, 0),
        transfersInTransit: transit.filter((t) => cards.some((c) => c.id === t.from || c.id === t.to)).length,
      },
      branches: cards,
    };
  });
}
