import { and, eq, inArray, sql } from "drizzle-orm";
import { writeAssignmentHistory } from "./branch-history";
import * as z from "zod";
import { withTenantDb, type TenantDb } from "../db/tenant";
import { members } from "../db/schema/auth";
import { branchAccess, branches, organizations } from "../db/schema/org";
import { activityLog } from "../db/schema/sections";
import { memberControls } from "../db/schema/team";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { notifySafe } from "./notifications";
import { authorize } from "./rbac/authorize";
import {
  DELEGABLE_PERMISSIONS,
  effectivePermissions,
  isDelegable,
  parseRoleList,
} from "./rbac/permissions";

/**
 * 0023 — "Équipe" version pro. The Owner (members.manage):
 *  - suspends / reactivates / removes an employee (history kept, access cut
 *    immediately on every server action);
 *  - adds AND removes branch access;
 *  - switches delegable permissions on/off per person, on top of the role;
 *  - imposes the point-of-sale mode (simple / expert / free choice).
 * Every decision is written to the activity log.
 */

async function loadTarget(db: TenantDb, memberId: string) {
  const [m] = await db
    .select({ id: members.id, userId: members.userId, role: members.role })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!m) throw new ApiError(404, "MEMBER_NOT_FOUND", "Membre introuvable");
  return m;
}

function assertNotOwner(role: string) {
  if (parseRoleList(role).includes("owner")) {
    throw new ApiError(400, "OWNER_PROTECTED", "Le propriétaire ne peut pas être suspendu ni limité.");
  }
}

/** Controls + branch access + last activity of every member (Owner/Admin view). */
export async function teamOverview(headers: Headers) {
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "members.invite" });
    const rows = await db
      .select({
        memberId: members.id,
        userId: members.userId,
        role: members.role,
        sellerGoalMinor: members.sellerGoalMinor,
        status: memberControls.status,
        statusReason: memberControls.statusReason,
        grants: memberControls.permissionGrants,
        denies: memberControls.permissionDenies,
      })
      .from(members)
      .leftJoin(memberControls, eq(memberControls.memberId, members.id));
    const access = await db.select({ userId: branchAccess.userId, branchId: branchAccess.branchId }).from(branchAccess);
    const { rows: last } = await db.execute(sql`
      SELECT actor_id, max(created_at) AS at FROM activity_log GROUP BY actor_id`);
    const lastBy = new Map((last as Array<{ actor_id: string; at: string }>).map((r) => [r.actor_id, r.at]));
    return {
      delegable: DELEGABLE_PERMISSIONS,
      members: rows.map((r) => ({
        memberId: r.memberId,
        userId: r.userId,
        role: r.role,
        sellerGoalMinor: Number(r.sellerGoalMinor ?? 0),
        status: parseRoleList(r.role).includes("owner") ? "active" : (r.status ?? "active"),
        statusReason: r.statusReason ?? null,
        grants: r.grants ?? [],
        denies: r.denies ?? [],
        permissions: [...effectivePermissions(r.role, { grants: r.grants, denies: r.denies })],
        branchIds: access.filter((a) => a.userId === r.userId).map((a) => a.branchId),
        lastActivityAt: lastBy.get(r.userId) ?? null,
      })),
    };
  });
}

const statusBody = z
  .object({
    memberId: z.string().min(1),
    status: z.enum(["active", "suspended", "removed"]),
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

const STATUS_LABEL = { active: "réactivé", suspended: "suspendu", removed: "retiré de l’équipe" } as const;

export async function setMemberStatus(headers: Headers, raw: unknown) {
  const body = statusBody.parse(raw);
  if (body.status !== "active" && (!body.reason || body.reason.length < 3)) {
    throw new ApiError(400, "REASON_REQUIRED", "Indiquez un motif (au moins 3 caractères).");
  }
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "members.manage" });
    const target = await loadTarget(db, body.memberId);
    assertNotOwner(target.role);
    if (target.userId === userId) throw new ApiError(400, "SELF_ACTION", "Vous ne pouvez pas modifier votre propre accès.");
    const reason = body.status === "active" ? null : body.reason ?? null;
    await db
      .insert(memberControls)
      .values({ memberId: target.id, orgId, status: body.status, statusReason: reason, updatedBy: userId })
      .onConflictDoUpdate({ target: memberControls.memberId, set: { status: body.status, statusReason: reason, updatedBy: userId, updatedAt: new Date() } });
    await db.insert(activityLog).values({
      orgId,
      actorId: userId,
      action: `Membre ${STATUS_LABEL[body.status]}`,
      detail: { memberId: target.id, status: body.status, reason },
    });
    if (body.status === "active") {
      await notifySafe(db, { orgId, type: "team.changed", title: "Votre accès a été réactivé", body: "Vous pouvez de nouveau travailler dans l’application.", link: "/post-auth", userIds: [target.userId] });
    }
    return { ok: true, status: body.status };
  });
}

const permsBody = z
  .object({
    memberId: z.string().min(1),
    grants: z.array(z.string().max(40)).max(40),
    denies: z.array(z.string().max(40)).max(40),
  })
  .strict();

export async function setMemberPermissions(headers: Headers, raw: unknown) {
  const body = permsBody.parse(raw);
  const bad = [...body.grants, ...body.denies].filter((p) => !isDelegable(p));
  if (bad.length) throw new ApiError(400, "NOT_DELEGABLE", `Ces droits ne peuvent pas être attribués individuellement : ${bad.join(", ")}`);
  const grants = [...new Set(body.grants)];
  const denies = [...new Set(body.denies)].filter((d) => !grants.includes(d));
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "members.manage" });
    const target = await loadTarget(db, body.memberId);
    assertNotOwner(target.role);
    await db
      .insert(memberControls)
      .values({ memberId: target.id, orgId, permissionGrants: grants, permissionDenies: denies, updatedBy: userId })
      .onConflictDoUpdate({ target: memberControls.memberId, set: { permissionGrants: grants, permissionDenies: denies, updatedBy: userId, updatedAt: new Date() } });
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Droits individuels modifiés", detail: { memberId: target.id, grants, denies } });
    await notifySafe(db, { orgId, type: "team.changed", title: "Vos droits ont été mis à jour", body: "Le propriétaire a modifié ce que vous pouvez faire dans l’application.", link: "/post-auth", userIds: [target.userId] });
    return { ok: true, grants, denies, permissions: [...effectivePermissions(target.role, { grants, denies })] };
  });
}

const revokeBody = z.object({ branchId: z.string().uuid(), userId: z.string().min(1) }).strict();

/** Remove an employee's access to ONE branch (grant existed before 0023; revoke is new). */
export async function revokeBranchAccess(headers: Headers, raw: unknown) {
  const body = revokeBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "branches.manage" });
    const [m] = await db.select({ role: members.role }).from(members).where(eq(members.userId, body.userId)).limit(1);
    if (!m) throw new ApiError(400, "NOT_A_MEMBER", "Cet utilisateur n’est pas membre de l’organisation");
    if (parseRoleList(m.role).includes("owner") && body.userId === userId) {
      throw new ApiError(400, "SELF_ACTION", "Vous ne pouvez pas retirer votre propre accès.");
    }
    const removed = await db
      .delete(branchAccess)
      .where(and(eq(branchAccess.branchId, body.branchId), eq(branchAccess.userId, body.userId)))
      .returning({ id: branchAccess.id, role: branchAccess.role, jobTitle: branchAccess.jobTitle });
    const [b] = await db.select({ name: branches.name }).from(branches).where(eq(branches.id, body.branchId)).limit(1);
    // 0024 — the assignment row goes, its trace stays (immutable history).
    if (removed[0]) {
      await writeAssignmentHistory(db, { orgId, branchId: body.branchId, branchName: b?.name ?? null, userId: body.userId, action: "revoked", role: removed[0].role, jobTitle: removed[0].jobTitle, actorId: userId });
    }
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Accès succursale retiré", detail: { userId: body.userId, branchId: body.branchId, branch: b?.name ?? null } });
    return { ok: true, removed: removed.length };
  });
}

const posModeBody = z.object({ posMode: z.enum(["free", "simple", "expert"]) }).strict();

/** The Owner imposes the sale rhythm for the whole team (or leaves the choice). */
export async function setPosMode(headers: Headers, raw: unknown) {
  const { posMode } = posModeBody.parse(raw);
  const { userId, orgId } = await requireActiveOrg(headers);
  return withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "org.settings.manage" });
    await db.update(organizations).set({ posMode, updatedAt: new Date() }).where(eq(organizations.id, orgId));
    await db.insert(activityLog).values({ orgId, actorId: userId, action: "Mode de vente modifié", detail: { posMode } });
    return { ok: true, posMode };
  });
}

/** Members a given user may address in the chat (for DMs) — names come from listMembers. */
export async function memberUserIds(db: TenantDb, userIds: string[]) {
  if (userIds.length === 0) return new Set<string>();
  const rows = await db.select({ userId: members.userId }).from(members).where(inArray(members.userId, userIds));
  return new Set(rows.map((r) => r.userId));
}
