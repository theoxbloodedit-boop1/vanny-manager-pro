import { eq, and } from "drizzle-orm";
import { isClearedToAct } from "../signup-policy";
import type { TenantDb } from "../../db/tenant";
import { members, users } from "../../db/schema/auth";
import { getAuthDb } from "../../auth/db";
import { memberControls } from "../../db/schema/team";
import { branchAccess } from "../../db/schema/org";
import { enforceOrgAccess, OrgAccessError } from "../access";
import {
  BRANCH_SCOPED,
  parseRoleList,
  effectivePermissions,
  assignmentPermissions,
  isOrgWideRole,
  type Permission,
  type Role,
} from "./permissions";

/**
 * `authorize()` — the SINGLE authorization entry point (ADR-0001 rule 1).
 *
 * Call it inside `withTenantDb(orgId, async (db) => { await authorize(db, {...}); ... })`.
 * The db is already scoped to the org by RLS, so membership and branch
 * lookups can only ever see THIS tenant's rows.
 *
 * Returns the caller's role on success, or throws an `AuthorizationError`
 * with a machine-readable `reason` so the API layer can map it to 403 (or
 * 404 for "not a member", which we deliberately do NOT distinguish from a
 * 403 to avoid org-existence oracle leaks).
 */
export class AuthorizationError extends Error {
  readonly reason:
    | "NOT_A_MEMBER"
    | "FORBIDDEN"
    | "NO_BRANCH_ACCESS"
    | "APPROVAL_REVOKED"
    | "ORG_READ_ONLY"
    | "ORG_SUSPENDED"
    | "MEMBER_SUSPENDED"
    | "BRANCH_ACCESS_SUSPENDED";
  readonly status = 403;
  constructor(reason: AuthorizationError["reason"], message: string) {
    super(message);
    this.name = "AuthorizationError";
    this.reason = reason;
  }
}

export interface AuthzContext {
  userId: string;
  permission: Permission;
  /** Required when `permission` is in BRANCH_SCOPED. */
  branchId?: string;
}

/**
 * Resolve the caller's role within the current (RLS-scoped) org.
 * Returns null when the user is not a member of this org.
 */
export async function resolveRole(
  db: TenantDb,
  userId: string,
): Promise<string | null> {
  const rows = await db
    .select({ role: members.role })
    .from(members)
    .where(eq(members.userId, userId))
    .limit(1);
  return rows[0]?.role ?? null;
}

/**
 * ADR-0014 (CTO): approval-contingency check, enforced server-side on EVERY
 * sensitive operation.
 *
 * A user who is NOT email-verified can only hold a NON-owner seat because they
 * accepted an invitation — which required a manual approval (owners are created
 * by onboarding, which is not verification-gated, and owners are never
 * invitable). Such a seat's access is therefore CONTINGENT on the approval
 * still being in effect. If the approval is revoked, the very next operation is
 * blocked here — immediately, for an already-active session — WITHOUT removing
 * the membership or the session (those remain separate, deliberate actions).
 *
 * Owners are exempt: their seat came from organization creation, not from an
 * approval. Organization creation is itself gated on verified-or-approved —
 * both `/api/onboarding` and the raw Better Auth `/organization/create`
 * endpoint (audit F1, `canUserCreateOrganization` in src/auth/index.ts).
 * The exemption is deliberately KEPT: owners created before those gates
 * existed (client-only gate, email delivery disabled by default) may be
 * neither verified nor approved, and must not be locked out by a deploy.
 * Review them first (see docs/runbooks/f1-unapproved-owners.md).
 */
async function ensureApprovalInEffect(userId: string): Promise<void> {
  // The platform `user` row is read through the AUTH role, never the tenant
  // role: in production the tenant role (vanny_tenant_app) has no access to
  // identity tables (least privilege). A fresh autocommit read on its own
  // connection still sees the latest COMMITTED revocation — every call.
  const rows = await getAuthDb()
    .select({
      emailVerified: users.emailVerified,
      manuallyApproved: users.manuallyApproved,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const u = rows[0];
  // Missing row for a non-owner member is a data-integrity anomaly (FK on
  // member.user_id) — fail closed. Open sign-up policy: the owner's
  // invitation is enough (signup-policy.ts).
  if (!u || !isClearedToAct(u)) {
    throw new AuthorizationError(
      "APPROVAL_REVOKED",
      "La vérification ou l’approbation manuelle de ce compte n’est pas active. " +
        "Les opérations protégées sont bloquées; contactez l’équipe VANNY pour vérifier le statut du compte.",
    );
  }
}

/**
 * 0023 — membership + Owner decisions for this person (status, à-la-carte
 * permissions). No member_controls row = active, role defaults.
 */
export async function resolveMembership(db: TenantDb, userId: string) {
  const rows = await db
    .select({
      memberId: members.id,
      role: members.role,
      status: memberControls.status,
      grants: memberControls.permissionGrants,
      denies: memberControls.permissionDenies,
    })
    .from(members)
    .leftJoin(memberControls, eq(memberControls.memberId, members.id))
    .where(eq(members.userId, userId))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return { memberId: r.memberId, role: r.role, status: r.status ?? "active", grants: r.grants ?? [], denies: r.denies ?? [] };
}

/**
 * Membership + person-wide checks shared by every authorization path:
 * member of THIS org, approval still in effect (non-owners), not suspended.
 */
async function loadSubject(db: TenantDb, userId: string) {
  const membership = await resolveMembership(db, userId);
  if (!membership) {
    throw new AuthorizationError(
      "NOT_A_MEMBER",
      "Vous n’êtes pas membre de cette organisation.",
    );
  }
  // Non-owner, non-verified members act only while their manual approval is in
  // effect. Checked on every call so a revocation takes effect immediately.
  const roles = parseRoleList(membership.role);
  if (!roles.includes("owner")) {
    await ensureApprovalInEffect(userId);
    // 0023 — a suspended / removed employee is blocked on EVERY action,
    // immediately (no reconnection needed). The Owner can never be suspended.
    if (membership.status !== "active") {
      throw new AuthorizationError(
        "MEMBER_SUSPENDED",
        membership.status === "removed"
          ? "Votre accès à cette entreprise a été retiré par le propriétaire."
          : "Votre accès est suspendu par le propriétaire. Contactez-le pour le réactiver.",
      );
    }
  }
  return { ...membership, roles, orgWide: isOrgWideRole(membership.role) };
}

type Subject = Awaited<ReturnType<typeof loadSubject>>;

/** 0024 — the staff assignment of `userId` in `branchId` (null = none). */
async function loadAssignment(db: TenantDb, userId: string, branchId: string) {
  const [a] = await db
    .select({
      role: branchAccess.role,
      status: branchAccess.status,
      grants: branchAccess.permissionGrants,
      denies: branchAccess.permissionDenies,
    })
    .from(branchAccess)
    .where(and(eq(branchAccess.userId, userId), eq(branchAccess.branchId, branchId)))
    .limit(1);
  return a ?? null;
}

async function orgAccessGate(db: TenantDb, permission: Permission) {
  // F5 — the SaaS platform's sanction (manual) or expired subscription
  // (automatic read-only) applies to EVERY member, owners included.
  try {
    await enforceOrgAccess(db, permission);
  } catch (e) {
    if (e instanceof OrgAccessError) throw new AuthorizationError(e.reason, e.message);
    throw e;
  }
}

export async function authorize(
  db: TenantDb,
  ctx: AuthzContext,
): Promise<Role> {
  const subject = await loadSubject(db, ctx.userId);
  const basePerms = effectivePermissions(subject.role, subject);

  if (BRANCH_SCOPED.has(ctx.permission) && !ctx.branchId) {
    if (!basePerms.has(ctx.permission)) {
      throw new AuthorizationError("FORBIDDEN", `Le rôle n’autorise pas : ${ctx.permission}`);
    }
    // A branch-scoped permission must always be checked against a branch.
    // Failing closed here prevents a future caller from silently dropping
    // the branchId and widening access.
    throw new AuthorizationError(
      "NO_BRANCH_ACCESS",
      `La permission ${ctx.permission} nécessite une succursale.`,
    );
  }

  // Owners and admins pilot the whole organization: they reach every branch
  // without an assignment. Every other role works ONLY in the branches it is
  // assigned to, with the role / rights of THAT assignment (0024) — for any
  // permission as soon as a branch is targeted (branch_id tampering → 403).
  if (ctx.branchId && !subject.orgWide) {
    const a = await loadAssignment(db, ctx.userId, ctx.branchId);
    if (!a) {
      if (!basePerms.has(ctx.permission)) {
        throw new AuthorizationError("FORBIDDEN", `Le rôle n’autorise pas : ${ctx.permission}`);
      }
      // Compatibility (pre-0024 seats): a member with NO assignment anywhere
      // keeps his org-level READ rights on a branch (e.g. an accountant
      // viewing a cash session). Branch-scoped actions (sell, cash, stock
      // moves, expenses) always need a real, active assignment.
      if (!BRANCH_SCOPED.has(ctx.permission)) {
        const any = await db.select({ id: branchAccess.id }).from(branchAccess).where(eq(branchAccess.userId, ctx.userId)).limit(1);
        if (any.length === 0) {
          await orgAccessGate(db, ctx.permission);
          return subject.roles[0] as Role;
        }
      }
      throw new AuthorizationError(
        "NO_BRANCH_ACCESS",
        "Vous n’avez pas d’accès à cette succursale.",
      );
    }
    if (a.status !== "active") {
      throw new AuthorizationError(
        "BRANCH_ACCESS_SUSPENDED",
        "Votre accès à cette succursale est suspendu par le propriétaire.",
      );
    }
    const perms = assignmentPermissions(subject.role, subject, a);
    if (!perms.has(ctx.permission)) {
      throw new AuthorizationError(
        "FORBIDDEN",
        `Votre rôle dans cette succursale n’autorise pas : ${ctx.permission}`,
      );
    }
    await orgAccessGate(db, ctx.permission);
    return (parseRoleList(a.role ?? subject.role)[0] ?? subject.roles[0]) as Role;
  }

  if (!basePerms.has(ctx.permission)) {
    throw new AuthorizationError(
      "FORBIDDEN",
      `Le rôle n’autorise pas : ${ctx.permission}`,
    );
  }
  await orgAccessGate(db, ctx.permission);
  return subject.roles[0] as Role;
}

/**
 * 0024 — Authorization for a CONSOLIDATED read (reports, stock, movements…).
 *
 * - `branchId` given → exactly `authorize()` for that branch → [branchId].
 * - Owner / Admin → whole organization → `branchIds: null` (= every branch).
 * - Other roles → ONLY the active assignments whose (branch) role grants the
 *   permission. A manager of ONE branch no longer sees the whole company.
 * - Compatibility: a member with NO assignment at all (legacy org-level
 *   seat, e.g. an accountant) keeps the pre-0024 behaviour (role-wide).
 */
export async function authorizeBranchScope(
  db: TenantDb,
  ctx: { userId: string; permission: Permission; branchId?: string | null | undefined },
): Promise<{ orgWide: boolean; branchIds: string[] | null }> {
  if (ctx.branchId) {
    // A malformed id (query string) must not reach SQL as a uuid cast error.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ctx.branchId)) {
      throw new AuthorizationError("NO_BRANCH_ACCESS", "Succursale inconnue.");
    }
    await authorize(db, { userId: ctx.userId, permission: ctx.permission, branchId: ctx.branchId });
    return { orgWide: false, branchIds: [ctx.branchId] };
  }
  const subject: Subject = await loadSubject(db, ctx.userId);
  if (subject.orgWide) {
    await authorize(db, { userId: ctx.userId, permission: ctx.permission });
    return { orgWide: true, branchIds: null };
  }
  const rows = await db
    .select({
      branchId: branchAccess.branchId,
      role: branchAccess.role,
      status: branchAccess.status,
      grants: branchAccess.permissionGrants,
      denies: branchAccess.permissionDenies,
    })
    .from(branchAccess)
    .where(eq(branchAccess.userId, ctx.userId));
  if (rows.length === 0) {
    await authorize(db, { userId: ctx.userId, permission: ctx.permission });
    return { orgWide: false, branchIds: null };
  }
  const allowed = rows
    .filter((r) => r.status === "active" && assignmentPermissions(subject.role, subject, r).has(ctx.permission))
    .map((r) => r.branchId);
  if (allowed.length === 0) {
    throw new AuthorizationError("FORBIDDEN", `Votre rôle n’autorise pas : ${ctx.permission}`);
  }
  await orgAccessGate(db, ctx.permission);
  return { orgWide: false, branchIds: allowed };
}
