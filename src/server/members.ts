import { eq, inArray, or, sql, desc, and, type SQL } from "drizzle-orm";
import * as z from "zod";
import { getAuthDb } from "../auth/db";
import { getAuth } from "../auth";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { branches, branchAccess, organizations } from "../db/schema/org";
import { invitations, members, users } from "../db/schema/auth";
import { activityLog } from "../db/schema/sections";
import { customers } from "../db/schema/sales";
import { uuidv7 } from "../lib/uuid";
import { ApiError, isUniqueViolation } from "./errors";
import { isManuallyApproved } from "./manual-approval";
import { normalizePhone, PhoneError } from "./phone";
import { authorize } from "./rbac/authorize";
import { ROLES, ROLE_LABELS, isOrgWideRole, parseRoleList, type Role } from "./rbac/permissions";
import { activities } from "../db/schema/catalog";
import { branchActivities } from "../db/schema/branch-ops";
import { SECTORS, type Sector } from "../lib/catalog-templates";
import { insertActivityWithCategories } from "./activity-seed";
import { writeAssignmentHistory } from "./branch-history";

/**
 * Services over branches, members and invitations (ROADMAP 1.4/1.5).
 *
 * Every function: validate input → resolve the caller's active org → enforce
 * the business permission with `authorize()` (RLS-scoped) → perform the
 * operation. The org-level management permission is then re-checked by the
 * Better Auth plugin itself on the calls that need it (defense in depth).
 */

/**
 * Resolve the caller's active organization from a real membership, not just
 * the session pointer. A stale/missing pointer must not lock out an owner;
 * conversely, a pointer to an org they do not belong to is never trusted.
 */
export async function requireActiveOrg(headers: Headers): Promise<{
  userId: string;
  orgId: string;
}> {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user) throw new ApiError(401, "UNAUTHORIZED", "Authentification requise");

  const userId = session.user.id;
  const memberships = await getAuthDb()
    .select({ organizationId: members.organizationId, role: members.role })
    .from(members)
    .where(eq(members.userId, userId));
  if (memberships.length === 0) {
    throw new ApiError(404, "NO_ORGANIZATION", "Aucune organisation associée à ce compte.");
  }

  const organizationIds = [...new Set(memberships.map((membership) => membership.organizationId))];
  const existingOrganizations = await getAuthDb()
    .select({ id: organizations.id })
    .from(organizations)
    .where(inArray(organizations.id, organizationIds));
  const existingIds = new Set(existingOrganizations.map((organization) => organization.id));
  const validMemberships = memberships.filter((membership) => existingIds.has(membership.organizationId));
  const activeOrganizationId = session.session.activeOrganizationId;
  const activeMembership = validMemberships.find(
    (membership) => membership.organizationId === activeOrganizationId,
  );
  const selectedMembership = activeMembership ?? [...validMemberships].sort((a, b) => {
    const aOwner = a.role.includes("owner") ? 0 : 1;
    const bOwner = b.role.includes("owner") ? 0 : 1;
    return aOwner - bOwner;
  })[0];

  if (!selectedMembership) {
    throw new ApiError(404, "NO_ORGANIZATION", "Aucune organisation associée à ce compte.");
  }

  const orgId = selectedMembership.organizationId;
  if (orgId !== activeOrganizationId) {
    try {
      await auth.api.setActiveOrganization({ headers, body: { organizationId: orgId } });
    } catch {
      // Membership validation above is authoritative for this request.
    }
  }

  return { userId, orgId };
}

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Branches (succursales) — 0024: code, activity, currencies, manager.
// ---------------------------------------------------------------------------

const currencyList = z.array(z.enum(["USD", "CDF"])).min(1).max(2);
const branchCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,20}$/, "Code : lettres, chiffres, - ou _ (20 max).");

const branchBody = z.object({
  name: z.string().trim().min(1).max(120),
  address: z.string().max(500).optional(),
  phone: z.string().max(32).optional(),
  code: branchCode.optional(),
  /** Existing activity sold here (main trade). */
  primaryActivityId: z.string().uuid().optional(),
  /** OR create the activity on the fly (its sector seeds the categories). */
  newActivity: z.object({ sector: z.enum(SECTORS as unknown as [Sector, ...Sector[]]), name: z.string().trim().min(1).max(80).optional() }).optional(),
  /** Other activities also sold in this branch (each = its own unit). */
  activityIds: z.array(z.string().uuid()).max(10).optional(),
  managerUserId: z.string().min(1).max(100).optional(),
  allowedCurrencies: currencyList.optional(),
  isActive: z.boolean().optional(),
});

/**
 * Branches the caller may work in, with HIS role there (0024).
 * Owner / Admin: every branch. Employee: only his assignments (a suspended
 * assignment is listed with status "suspended" so the screen can explain it).
 * A legacy seat with no assignment at all keeps the old behaviour (all names).
 */
export async function listBranches(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    const [m] = await db.select({ role: members.role }).from(members).where(eq(members.userId, userId)).limit(1);
    if (!m) throw new ApiError(403, "NOT_A_MEMBER", "Vous n’êtes pas membre de cette organisation.");
    const all = await db.select().from(branches).orderBy(branches.createdAt);
    const links = await db
      .select({ branchId: branchActivities.branchId, activityId: activities.id, name: activities.name, sector: activities.sector })
      .from(branchActivities)
      .innerJoin(activities, eq(branchActivities.activityId, activities.id));
    const mine = await db
      .select({ branchId: branchAccess.branchId, role: branchAccess.role, jobTitle: branchAccess.jobTitle, status: branchAccess.status })
      .from(branchAccess)
      .where(eq(branchAccess.userId, userId));
    const mineBy = new Map(mine.map((a) => [a.branchId, a]));
    const orgWide = isOrgWideRole(m.role);
    const mainRole = parseRoleList(m.role)[0] ?? "seller";
    const visible = orgWide || mine.length === 0 ? all : all.filter((b) => mineBy.has(b.id));
    return visible.map((b) => {
      const a = mineBy.get(b.id);
      const myRole = (orgWide ? mainRole : (a?.role ?? mainRole)) as Role;
      return {
        ...b,
        activities: links.filter((l) => l.branchId === b.id).map((l) => ({ id: l.activityId, name: l.name, sector: l.sector })),
        myRole,
        myRoleLabel: ROLE_LABELS[myRole] ?? myRole,
        myJobTitle: a?.jobTitle ?? null,
        myStatus: orgWide ? "active" : (a?.status ?? "active"),
      };
    });
  });
}

async function assertActivities(db: TenantDb, ids: string[]) {
  if (ids.length === 0) return;
  const rows = await db.select({ id: activities.id }).from(activities).where(inArray(activities.id, ids));
  if (rows.length !== new Set(ids).size) throw new ApiError(400, "INVALID_ACTIVITY", "Activité introuvable.");
}

async function assertMemberUser(db: TenantDb, uid: string) {
  const [m] = await db.select({ role: members.role }).from(members).where(eq(members.userId, uid)).limit(1);
  if (!m) throw new ApiError(400, "NOT_A_MEMBER", "Cet utilisateur n’est pas membre de l’organisation");
  return m;
}

/** Replace the set of activities sold in a branch (primary first). */
async function syncBranchActivities(db: TenantDb, orgId: string, branchId: string, ids: string[]) {
  await db.delete(branchActivities).where(eq(branchActivities.branchId, branchId));
  for (const activityId of [...new Set(ids)]) {
    await db.insert(branchActivities).values({ id: uuidv7(), orgId, branchId, activityId }).onConflictDoNothing();
  }
}

/** Give the manager a "manager" assignment in this branch (never touches an Owner/Admin). */
async function ensureManagerAssignment(db: TenantDb, orgId: string, branchId: string, branchName: string, managerUserId: string, actorId: string) {
  const m = await assertMemberUser(db, managerUserId);
  if (isOrgWideRole(m.role)) return; // Owner / Admin already pilot every branch.
  const [existing] = await db
    .select({ id: branchAccess.id, role: branchAccess.role })
    .from(branchAccess)
    .where(and(eq(branchAccess.branchId, branchId), eq(branchAccess.userId, managerUserId)))
    .limit(1);
  if (existing) {
    if (existing.role === "manager") return;
    await db
      .update(branchAccess)
      .set({ role: "manager", status: "active", updatedBy: actorId, updatedAt: new Date() })
      .where(eq(branchAccess.id, existing.id));
    await writeAssignmentHistory(db, { orgId, branchId, branchName, userId: managerUserId, action: "updated", role: "manager", detail: { reason: "Gérant de la succursale" }, actorId });
    return;
  }
  await db.insert(branchAccess).values({ id: uuidv7(), orgId, branchId, userId: managerUserId, grantedBy: actorId, role: "manager", updatedBy: actorId });
  await writeAssignmentHistory(db, { orgId, branchId, branchName, userId: managerUserId, action: "assigned", role: "manager", detail: { reason: "Gérant de la succursale" }, actorId });
}

function mapBranchConflict(e: unknown): never {
  if (isUniqueViolation(e, "branches_org_code_uq")) {
    throw new ApiError(409, "BRANCH_CODE_EXISTS", "Ce code de succursale est déjà utilisé.");
  }
  if (isUniqueViolation(e, "branches_org_name_uq")) {
    throw new ApiError(409, "BRANCH_EXISTS", "Une succursale porte déjà ce nom.");
  }
  throw e;
}

/**
 * Create a branch inside the CURRENT company (never a new org / owner).
 * One transaction: branch + its activities (an activity can be created on the
 * fly: its sector seeds the categories, forms and units) + the manager's
 * assignment. Stock starts at zero (ledger), the cash register is created on
 * the first cash opening.
 */
export async function createBranch(headers: Headers, raw: unknown) {
  const body = branchBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const id = uuidv7();
  try {
    return await withTenantDb(orgId, async (db) => {
      await authorize(db, { userId, permission: "branches.manage" });
      let primaryActivityId = body.primaryActivityId ?? null;
      let createdActivity: { id: string; name: string; createdCategories: number } | null = null;
      if (body.newActivity) {
        await authorize(db, { userId, permission: "categories.manage" });
        createdActivity = await insertActivityWithCategories(db, { orgId, userId, sector: body.newActivity.sector, name: body.newActivity.name });
        primaryActivityId = createdActivity.id;
      }
      const activityIds = [...(primaryActivityId ? [primaryActivityId] : []), ...(body.activityIds ?? [])];
      await assertActivities(db, activityIds);
      if (body.managerUserId) await assertMemberUser(db, body.managerUserId);
      await db.insert(branches).values({
        id,
        orgId,
        name: body.name,
        address: body.address,
        phone: body.phone,
        code: body.code ? body.code.toUpperCase() : null,
        primaryActivityId,
        allowedCurrencies: body.allowedCurrencies ?? ["USD", "CDF"],
        managerUserId: body.managerUserId ?? null,
        isActive: body.isActive ?? true,
      });
      await syncBranchActivities(db, orgId, id, activityIds);
      if (body.managerUserId) await ensureManagerAssignment(db, orgId, id, body.name, body.managerUserId, userId);
      await db.insert(activityLog).values({ orgId, actorId: userId, action: "Succursale créée", detail: { branchId: id, name: body.name, code: body.code ?? null, activities: activityIds } });
      return { branchId: id, activityId: primaryActivityId, createdActivity };
    });
  } catch (e) {
    mapBranchConflict(e);
  }
}

/**
 * Update a branch's details. Body: { id, name?, address?, phone?, isActive?,
 * code?, primaryActivityId?, activityIds?, allowedCurrencies?, managerUserId? }.
 */
const updateBranchBody = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(120).optional(),
  address: z.string().max(500).nullable().optional(),
  phone: z.string().max(32).nullable().optional(),
  isActive: z.boolean().optional(),
  code: branchCode.nullable().optional(),
  primaryActivityId: z.string().uuid().nullable().optional(),
  activityIds: z.array(z.string().uuid()).max(10).optional(),
  allowedCurrencies: currencyList.optional(),
  managerUserId: z.string().min(1).max(100).nullable().optional(),
});

export async function updateBranch(headers: Headers, raw: unknown) {
  const body = updateBranchBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  try {
    await withTenantDb(orgId, async (db) => {
      await authorize(db, { userId, permission: "branches.manage" });
      // The branch must belong to THIS org (RLS-scoped: foreign id → no row).
      const [current] = await db
        .select({ id: branches.id, name: branches.name, primaryActivityId: branches.primaryActivityId })
        .from(branches)
        .where(eq(branches.id, body.id));
      if (!current) {
        throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
      }
      const fields: Partial<typeof branches.$inferInsert> = { updatedAt: new Date() };
      if (body.name !== undefined) fields.name = body.name;
      if (body.address !== undefined) fields.address = body.address;
      if (body.phone !== undefined) fields.phone = body.phone;
      if (body.isActive !== undefined) fields.isActive = body.isActive;
      if (body.code !== undefined) fields.code = body.code ? body.code.toUpperCase() : null;
      if (body.allowedCurrencies !== undefined) fields.allowedCurrencies = body.allowedCurrencies;
      if (body.primaryActivityId !== undefined) {
        if (body.primaryActivityId) await assertActivities(db, [body.primaryActivityId]);
        fields.primaryActivityId = body.primaryActivityId;
      }
      if (body.managerUserId !== undefined) {
        if (body.managerUserId) await assertMemberUser(db, body.managerUserId);
        fields.managerUserId = body.managerUserId;
      }
      await db.update(branches).set(fields).where(eq(branches.id, body.id));
      if (body.activityIds !== undefined || body.primaryActivityId !== undefined) {
        const primary = body.primaryActivityId !== undefined ? body.primaryActivityId : current.primaryActivityId;
        let others = body.activityIds;
        if (others === undefined) {
          const rows = await db.select({ a: branchActivities.activityId }).from(branchActivities).where(eq(branchActivities.branchId, body.id));
          others = rows.map((r) => r.a);
        }
        await assertActivities(db, others);
        await syncBranchActivities(db, orgId, body.id, [...(primary ? [primary] : []), ...others]);
      }
      if (body.managerUserId) {
        await ensureManagerAssignment(db, orgId, body.id, body.name ?? current.name, body.managerUserId, userId);
      }
      await db.insert(activityLog).values({ orgId, actorId: userId, action: "Succursale modifiée", detail: { branchId: body.id, fields: Object.keys(body).filter((k) => k !== "id") } });
    });
  } catch (e) {
    mapBranchConflict(e);
  }
  return { ok: true };
}

/**
 * Delete a branch (shop) — ONLY when it has no history.
 *
 * 0024: a branch that already sold, moved stock, opened a cash session or
 * shipped a transfer is NEVER deleted (sales would cascade away): the Owner
 * deactivates it instead (409 BRANCH_HAS_HISTORY). An empty branch (created
 * by mistake) is still deleted cleanly.
 */
const deleteBranchBody = z.object({ id: z.string().uuid() });

export async function deleteBranch(headers: Headers, raw: unknown) {
  const body = deleteBranchBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    const rows = await db
      .select({ id: branches.id })
      .from(branches)
      .where(eq(branches.id, body.id));
    if (rows.length === 0) {
      throw new ApiError(404, "NOT_FOUND", "Succursale introuvable.");
    }
    const { rows: hist } = await db.execute(sql`
      select
        exists(select 1 from sales where branch_id = ${body.id}::uuid) as s,
        exists(select 1 from stock_movements where branch_id = ${body.id}::uuid) as m,
        exists(select 1 from cash_sessions where branch_id = ${body.id}::uuid) as c,
        exists(select 1 from stock_transfers where from_branch_id = ${body.id}::uuid or to_branch_id = ${body.id}::uuid) as t
    `);
    const h = (hist as Array<{ s: boolean; m: boolean; c: boolean; t: boolean }>)[0];
    if (h && (h.s || h.m || h.c || h.t)) {
      throw new ApiError(
        409,
        "BRANCH_HAS_HISTORY",
        "Cette succursale a déjà des ventes, du stock ou une caisse : on ne la supprime pas, on la désactive (bouton « Désactiver »). Rien ne sera perdu.",
      );
    }
    await db
      .update(customers)
      .set({ branchId: null })
      .where(eq(customers.branchId, body.id));
    await db.delete(branches).where(eq(branches.id, body.id));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Succursale supprimée (vide)", detail: { branchId: body.id } });
  });

  return { ok: true };
}

/**
 * Grant a USER (already a member) access to a BRANCH = create his assignment.
 * Pre-0024 body { branchId, userId } still works (role = his main role).
 * 0024: optional { role, jobTitle } — the full editor is branch-staff.ts.
 */
const grantBody = z.object({
  branchId: z.string().uuid(),
  userId: z.string().min(1),
  role: z.enum(ROLES.filter((r) => r !== "owner") as [Role, ...Role[]]).optional(),
  jobTitle: z.string().trim().max(60).optional(),
});

export async function grantBranchAccess(headers: Headers, raw: unknown) {
  const body = grantBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);

  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    // The branch and the target user must both belong to THIS organization
    // (RLS-scoped: foreign ids simply yield no rows → 400, no leak).
    const [branch] = await db
      .select({ id: branches.id, name: branches.name })
      .from(branches)
      .where(eq(branches.id, body.branchId));
    if (!branch) {
      throw new ApiError(400, "INVALID_BRANCH", "Succursale introuvable");
    }
    const memberRows = await db
      .select({ id: members.id })
      .from(members)
      .where(eq(members.userId, body.userId));
    if (memberRows.length === 0) {
      throw new ApiError(400, "NOT_A_MEMBER", "Cet utilisateur n’est pas membre de l’organisation");
    }
    const inserted = await db
      .insert(branchAccess)
      .values({
        id: uuidv7(),
        orgId,
        branchId: body.branchId,
        userId: body.userId,
        grantedBy: userId,
        role: body.role ?? null,
        jobTitle: body.jobTitle || null,
        updatedBy: userId,
      })
      .onConflictDoNothing()
      .returning({ id: branchAccess.id });
    if (inserted.length > 0) {
      await writeAssignmentHistory(db, { orgId, branchId: body.branchId, branchName: branch.name, userId: body.userId, action: "assigned", role: body.role ?? null, jobTitle: body.jobTitle ?? null, actorId: userId });
    }
    return { ok: true };
  });
}

// ---------------------------------------------------------------------------
// Invitations (Better Auth owns the record; we attach branch grants)
// ---------------------------------------------------------------------------

const inviteableRoles = ROLES.filter((r) => r !== "owner") as [Role, ...Role[]];

const inviteBody = z.object({
  email: z.string().email().max(200),
  role: z.enum(inviteableRoles),
  /**
   * ADR-0032: invitee's WhatsApp number (E.164). Lets a WhatsApp-only account
   * (no real mailbox) accept the invitation by phone match.
   */
  phone: z.string().max(32).optional(),
  branchIds: z.array(z.string().uuid()).max(50).optional(),
});

/**
 * Invite a person by email with a role and branch assignments.
 *
 * Branch grants travel on the invitation (`branch_ids` additional field) and
 * are materialized into `branch_access` by the `afterAcceptInvitation` hook
 * when the member is actually added — an unaccepted invitation grants nothing.
 */
export async function inviteMember(headers: Headers, raw: unknown) {
  const body = inviteBody.parse(raw);
  // Normalize the invitee's WhatsApp number to E.164 so a phone account can
  // match this invitation later (ADR-0032). Invalid → clear French error.
  let invitePhone: string | undefined;
  if (body.phone) {
    try {
      invitePhone = normalizePhone(body.phone);
    } catch (e) {
      if (e instanceof PhoneError) {
        throw new ApiError(400, "INVALID_PHONE", `Numéro WhatsApp invalide : ${e.message}`);
      }
      throw e;
    }
  }
  const { userId, orgId } = await requireActiveOrg(headers);

  const wantedBranchIds = body.branchIds ? [...new Set(body.branchIds)] : [];

  // Branches must belong to this org (RLS-scoped: foreign ids yield no rows).
  // Skip the check entirely when no branches are requested (invite with no
  // branch access yet).
  if (wantedBranchIds.length > 0) {
    const valid = await withTenantDb(orgId, async (db) => {
      await authorize(db, { userId, permission: "members.invite" });
      const rows = await db
        .select({ id: branches.id })
        .from(branches)
        .where(inArray(branches.id, wantedBranchIds));
      return rows.length === wantedBranchIds.length;
    });
    if (!valid) {
      throw new ApiError(400, "INVALID_BRANCH", "Succursale inconnue pour cette organisation");
    }
  } else {
    await withTenantDb(orgId, (db) =>
      authorize(db, { userId, permission: "members.invite" }),
    );
  }

  const auth = getAuth();
  const invitation = await auth.api.createInvitation({
    body: {
      email: body.email,
      role: body.role,
      organizationId: orgId,
      branchIds: JSON.stringify(wantedBranchIds),
      ...(invitePhone ? { phone: invitePhone } : {}),
    },
    headers,
  });
  const invitationId = (invitation as { id: string }).id;
  await withTenantDb(orgId, async (db) => {
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Invitation membre créée", detail: { invitationId, email: body.email, role: body.role } });
  });
  return { invitationId };
}

const cancelInviteBody = z.object({ invitationId: z.string().min(1) });

export async function cancelInvitation(headers: Headers, raw: unknown) {
  const body = cancelInviteBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  await withTenantDb(orgId, (db) =>
    authorize(db, { userId, permission: "members.invite" }),
  );
  // organizationId is resolved from the session's active organization.
  await getAuth().api.cancelInvitation({
    body: { invitationId: body.invitationId },
    headers,
  });
  await withTenantDb(orgId, async (db) => {
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Invitation membre annulée", detail: { invitationId: body.invitationId } });
  });
  return { ok: true };
}

const roleBody = z.object({
  memberId: z.string().min(1),
  role: z.enum(inviteableRoles),
});

const sellerGoalBody = z.object({
  memberId: z.string().min(1),
  /** Objectif de CA en minor units (0 = aucun objectif). Jamais un bénéfice. */
  goalMinor: z.number().int().min(0).max(100_000_000_00),
});

/**
 * Fixe l'objectif de chiffre d'affaires individuel d'un vendeur.
 * Réservé au propriétaire/admin (permission `members.manage`). L'objectif est
 * un CA (minor units), jamais un bénéfice. 0 = supprimer l'objectif.
 */
export async function updateSellerGoal(headers: Headers, raw: unknown) {
  const body = sellerGoalBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const res = await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "members.manage" });
    const rows = await db.update(members)
      .set({ sellerGoalMinor: body.goalMinor })
      .where(and(eq(members.id, body.memberId), eq(members.organizationId, orgId)))
      .returning({ id: members.id, sellerGoalMinor: members.sellerGoalMinor });
    if (!rows[0]) throw new ApiError(404, "MEMBER_NOT_FOUND", "Membre introuvable");
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Objectif vendeur modifié", detail: { memberId: body.memberId, goalMinor: body.goalMinor } });
    return rows[0];
  });
  return { ok: true, sellerGoalMinor: Number(res.sellerGoalMinor) };
}

/**
 * Change a member's role. Roles are read from the database on every
 * authorize() call, so the change applies on the next request — no re-login
 * required (Gate 1).
 */
export async function changeMemberRole(headers: Headers, raw: unknown) {
  const body = roleBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  const auth = getAuth();

  // Last-owner guard: an organization must never be left without an owner.
  const target = await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "members.manage" });
    const rows = await db
      .select({ id: members.id, role: members.role })
      .from(members)
      .where(eq(members.id, body.memberId));
    if (rows.length === 0) {
      throw new ApiError(404, "MEMBER_NOT_FOUND", "Membre introuvable");
    }
    const owners = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(members)
      .where(sql`${members.role} LIKE '%owner%'`);
    return { role: rows[0]!.role, ownerCount: owners[0]!.count };
  });
  if (
    target.role.includes("owner") &&
    !body.role.includes("owner") &&
    target.ownerCount <= 1
  ) {
    throw new ApiError(400, "LAST_OWNER", "Une organisation doit garder au moins un propriétaire");
  }

  await auth.api.updateMemberRole({
    body: { memberId: body.memberId, role: body.role, organizationId: orgId },
    headers,
  });
  await withTenantDb(orgId, async (db) => {
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Rôle membre modifié", detail: { memberId: body.memberId, previousRole: target.role, role: body.role } });
  });
  return { ok: true };
}

export async function listMembers(headers: Headers) {
  const { orgId } = await requireActiveOrg(headers);
  // The plugin enforces membership on the org; business reads are RLS-scoped.
  const result = (await getAuth().api.listMembers({
    query: { organizationId: orgId },
    headers,
  })) as {
    members: {
      id: string;
      role: string;
      user: { id: string; name: string; email: string };
    }[];
    total: number;
  };

  // ADR-0016: attach the WhatsApp number to phone accounts so the admin UI
  // shows the number instead of the virtual email. Platform `user` table.
  if (result.members.length > 0) {
    const db = getAuthDb();
    const rows = await db
      .select({ id: users.id, phone: users.phone })
      .from(users)
      .where(inArray(users.id, result.members.map((m) => m.user.id)));
    const phoneById = new Map(rows.map((r) => [r.id, r.phone]));
    for (const m of result.members) {
      (m.user as { phone?: string | null }).phone =
        phoneById.get(m.user.id) ?? null;
    }
  }
  return result;
}

/**
 * Read the signed-in user's WhatsApp number (E.164) from the platform user
 * row. The Better Auth session only carries name/email/emailVerified — the
 * phone number (ADR-0016) is a custom column read separately (as in me.ts).
 */
async function getUserPhone(userId: string): Promise<string | null> {
  const row = await getAuthDb()
    .select({ phone: users.phone })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row[0]?.phone ?? null;
}

/** Pending invitations addressed to the signed-in user's email or phone. */
export async function myInvitations(headers: Headers) {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user) throw new ApiError(401, "UNAUTHORIZED", "Authentification requise");

  // ADR-0020/0032: the invitation is the trust anchor. `listUserInvitations`
  // is email-gated, which blocks an unverified invitee from ever seeing (and
  // thus accepting) their invitation. Read the invitation rows directly by the
  // session email OR phone (a WhatsApp account has no real email — its
  // deterministic virtual email never matches an email-based invitation, so we
  // match on `user.phone`). The accept gate already permits this.
  const phone = await getUserPhone(session.user.id);

  if (session.user.email || phone) {
    const db = getAuthDb();
    const emailCond = session.user.email
      ? eq(invitations.email, session.user.email)
      : null;
    const phoneCond = phone
      ? eq(invitations.phone, phone)
      : null;
    return db
      .select({
        id: invitations.id,
        organizationId: invitations.organizationId,
        email: invitations.email,
        role: invitations.role,
        status: invitations.status,
        phone: invitations.phone,
      })
      .from(invitations)
      .where(
        or(
          ...([emailCond, phoneCond].filter((c): c is NonNullable<typeof c> => Boolean(c)) as SQL[]),
        ),
      )
      .orderBy(desc(invitations.createdAt));
  }
  return auth.api.listUserInvitations({ headers });
}

/**
 * Pending invitations OF the active organization (management view).
 * The plugin only lets members who may manage invitations see this list.
 */
export async function listOrgInvitations(headers: Headers) {
  const { orgId } = await requireActiveOrg(headers);
  return getAuth().api.listInvitations({
    query: { organizationId: orgId },
    headers,
  });
}

export async function acceptInvitation(headers: Headers, raw: unknown) {
  const body = z.object({ invitationId: z.string().min(1) }).parse(raw);
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user) throw new ApiError(401, "UNAUTHORIZED", "Authentification requise");
  // ADR-0014 verification gate, ADR-0020 revised. The plugin's own email
  // check on acceptance is disabled (requireEmailVerificationOnInvitation:
  // false), so we enforce it here. A user may accept if their email is
  // VERIFIED or they are MANUALLY APPROVED (audited operator action).
  //
  // ADR-0020: a user who holds a VALID PENDING invitation for this org is
  // ALSO allowed to accept, because the invitation itself is the trust anchor
  // — the owner vouched for this specific person by emailing them the
  // invitation. This is what makes invitations work end-to-end WITHOUT a
  // working mailbox (no Resend): the invitee signs up with the invited email
  // (pre-filled by the shared link) and accepts immediately. The plugin STILL
  // enforces the invitation token (valid/expiring/single-use), the
  // recipient-email match (cross-tenant acceptance is impossible by
  // construction), and permission control — the link's security is
  // unchanged. Approval never implies emailVerified.
  if (!session.user.emailVerified) {
    const approved = await isManuallyApproved(session.user.id);
    if (approved) {
      // fall through to accept
    } else {
      // ADR-0020: check whether THIS user holds the VALID PENDING invitation
      // they are accepting — by a direct platform lookup on the invitation
      // row (NOT via listUserInvitations, which is itself email-gated and
      // would fail for an unverified user). The invitation is the trust
      // anchor: the owner vouched for this specific recipient by emailing the
      // invitation. We verify the recipient email matches the session user
      // and the invitation is pending + unexpired. Fail-closed otherwise.
      const db = getAuthDb();
      const invRows = await db
        .select({
          email: invitations.email,
          phone: invitations.phone,
          status: invitations.status,
          expiresAt: invitations.expiresAt,
        })
        .from(invitations)
        .where(eq(invitations.id, body.invitationId))
        .limit(1);
      const inv = invRows[0];
      const phone = await getUserPhone(session.user.id);
      // ADR-0032: the recipient may match by email OR by WhatsApp number (a
      // WhatsApp account's virtual email never equals the invitation email).
      const held =
        inv !== undefined &&
        inv.status === "pending" &&
        ((!!session.user.email &&
          inv.email.toLowerCase() === session.user.email.toLowerCase()) ||
          (!!phone && !!inv.phone && inv.phone === phone)) &&
        (inv.expiresAt.getTime() > Date.now());
      if (!held) {
        throw new ApiError(
          403,
          "VERIFICATION_REQUIRED",
          "This account must be verified or manually approved before accepting an invitation.",
        );
      }
    }
  }
  const accepted = await auth.api.acceptInvitation({ body: { invitationId: body.invitationId }, headers });
  // 0023 — tell the Owner/Admins that the employee joined (never fails the accept).
  try {
    const [inv] = await getAuthDb()
      .select({ organizationId: invitations.organizationId, role: invitations.role })
      .from(invitations)
      .where(eq(invitations.id, body.invitationId))
      .limit(1);
    if (inv?.organizationId) {
      const { notifySafe } = await import("./notifications");
      await withTenantDb(inv.organizationId, (db) =>
        notifySafe(db, {
          orgId: inv.organizationId,
          type: "team.joined",
          title: `${session.user.name || "Un employé"} a rejoint l’équipe`,
          body: `Rôle : ${inv.role ?? "membre"}. Vous pouvez régler ses accès dans Équipe.`,
          link: "/admin?section=team",
          permission: "members.invite",
          excludeUserId: session.user.id,
        }),
      );
    }
  } catch (e) {
    console.error("[notify] team.joined skipped:", e instanceof Error ? e.message : e);
  }
  return accepted;
}
