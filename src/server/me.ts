import { eq, inArray } from "drizzle-orm";
import { isClearedToAct } from "./signup-policy";
import { getAuthDb } from "../auth/db";
import { getAuth } from "../auth";
import { members, users } from "../db/schema/auth";
import { organizations } from "../db/schema/org";
import { ApiError } from "./errors";
import { takeCapturedMails } from "./email";
import { isVirtualEmail } from "./phone";
import { parseRoleList, effectivePermissions } from "./rbac/permissions";
import { withTenantDb } from "../db/tenant";
import { memberControls } from "../db/schema/team";
import { accessInfoFor, type AccessInfo } from "./access";
import { ensureOrgBilling } from "./platform-crm";

/**
 * Current-user profile (ROADMAP 1.6) — everything the shell UI needs:
 * identity, active organization, role, verification state.
 *
 * No browser-supplied organization id is ever trusted: the org comes from
 * the SESSION (server-side), then RLS scopes the membership lookup.
 */
export interface Me {
  authenticated: boolean;
  user?: {
    id: string;
    name: string;
    email: string;
    emailVerified: boolean;
    /** ADR-0016: E.164 phone number for phone accounts, null otherwise. */
    phone: string | null;
    /** ADR-0014/0016: operator-approved (distinct from emailVerified). */
    manuallyApproved: boolean;
    /** May create a business / act (sign-up policy, see signup-policy.ts). */
    cleared: boolean;
  };
  organization?: {
    id: string;
    name: string;
    slug: string;
    businessSector: string;
    baseCurrency: string;
    timezone: string | null;
    /** ADR-0015: tenant tone (static catalog id) or null = neutral. */
    themeId: string | null;
    /** ADR-0020: tenant branding — display name, logo, accent override. */
    brandName: string | null;
    logoUrl: string | null;
    brandColor: string | null;
    /** 0023 — point-of-sale mode chosen by the Owner: free | simple | expert. */
    posMode: "free" | "simple" | "expert";
  } | null;
  role?: string | null;
  /** 0023 — active | suspended | removed (Owner decision). */
  memberStatus?: "active" | "suspended" | "removed";
  /** 0023 — notification types this person muted. */
  notificationMutes?: string[];
  /** ADR-0022: effective business permissions (union over all roles) — the
   *  UI uses this to gate panels (e.g. vault) instead of role comparisons. */
  permissions?: string[];
  /** F5: access state of the active org (sanction / expired subscription)
   *  and the banner to show. Absent when unknown. */
  access?: AccessInfo | null;
  /** ADR-0022: ALL organizations the user belongs to (for the multi-activity
   *  selector — one account, several businesses, one place to manage all). */
  organizations?: Array<{
    id: string;
    name: string;
    slug: string;
    businessSector: string;
    baseCurrency: string;
    logoUrl: string | null;
    brandName: string | null;
    isActive: boolean;
  }>;
}

export async function getMe(headers: Headers): Promise<Me> {
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user) return { authenticated: false };

  // Identity flags live on the platform user row.
  const authDb = getAuthDb();
  const flagRows = await authDb
    .select({ phone: users.phone, manuallyApproved: users.manuallyApproved })
    .from(users)
    .where(eq(users.id, session.user.id))
    .limit(1);

  const me: Me = {
    authenticated: true,
    user: {
      id: session.user.id,
      name: session.user.name,
      email: session.user.email,
      emailVerified: session.user.emailVerified,
      phone: flagRows[0]?.phone ?? null,
      manuallyApproved: flagRows[0]?.manuallyApproved ?? false,
      cleared: isClearedToAct({
        emailVerified: session.user.emailVerified,
        manuallyApproved: flagRows[0]?.manuallyApproved ?? false,
      }),
    },
    organization: null,
    role: null,
    organizations: [],
  };

  // Resolve memberships first, then validate the session's active org against
  // them. A stale activeOrganizationId must never hide an existing membership
  // and send an established user to onboarding.
  const membershipRows = await authDb
    .select({ organizationId: members.organizationId, role: members.role })
    .from(members)
    .where(eq(members.userId, session.user.id));
  if (membershipRows.length === 0) return me;

  const orgIds = [...new Set(membershipRows.map((row) => row.organizationId))];
  const orgRows = await authDb
    .select({
      id: organizations.id,
      name: organizations.name,
      slug: organizations.slug,
      businessSector: organizations.businessSector,
      baseCurrency: organizations.baseCurrency,
      timezone: organizations.timezone,
      themeId: organizations.themeId,
      brandName: organizations.brandName,
      logoUrl: organizations.logoUrl,
      brandColor: organizations.brandColor,
      posMode: organizations.posMode,
    })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));

  const orgById = new Map(orgRows.map((row) => [row.id, row]));
  const validMemberships = membershipRows.filter((row) => orgById.has(row.organizationId));
  if (validMemberships.length === 0) return me;

  const activeId = session.session.activeOrganizationId;
  const activeMembership = validMemberships.find((row) => row.organizationId === activeId);
  const orderedMemberships = [...validMemberships].sort((a, b) => {
    const aOwner = a.role.includes("owner") ? 0 : 1;
    const bOwner = b.role.includes("owner") ? 0 : 1;
    return aOwner - bOwner;
  });
  const selectedMembership = activeMembership ?? orderedMemberships[0]!;
  const orgId = selectedMembership.organizationId;

  // Repair the session when its org is absent, stale, or no longer a member of.
  if (orgId !== activeId) {
    try {
      await auth.api.setActiveOrganization({ headers, body: { organizationId: orgId } });
    } catch {
      // The membership-backed result remains authoritative for this request.
    }
  }

  const org = orgById.get(orgId)!;
  me.organization = {
    id: org.id,
    name: org.name,
    slug: org.slug,
    businessSector: org.businessSector ?? "",
    baseCurrency: org.baseCurrency ?? "",
    timezone: org.timezone ?? null,
    themeId: org.themeId ?? null,
    brandName: org.brandName ?? null,
    logoUrl: org.logoUrl ?? null,
    brandColor: org.brandColor ?? null,
    posMode: org.posMode === "simple" || org.posMode === "expert" ? org.posMode : "free",
  };

  const roles = parseRoleList(selectedMembership.role);
  me.role = roles[0] ?? null;
  // 0023 — Owner decisions for this person (status + à-la-carte permissions).
  const controls = await withTenantDb(orgId, async (db) => {
    const rows = await db
      .select({ status: memberControls.status, grants: memberControls.permissionGrants, denies: memberControls.permissionDenies, mutes: memberControls.notificationMutes })
      .from(memberControls)
      .innerJoin(members, eq(members.id, memberControls.memberId))
      .where(eq(members.userId, session.user.id))
      .limit(1);
    return rows[0] ?? null;
  });
  const status = (controls?.status ?? "active") as "active" | "suspended" | "removed";
  me.memberStatus = roles.includes("owner") ? "active" : status;
  me.notificationMutes = controls?.mutes ?? [];
  me.permissions = me.memberStatus === "active" ? [...effectivePermissions(selectedMembership.role, controls)] : [];
  // New business: create its 15-day trial + read-only date right away
  // (previously only when the VANNY console was opened).
  await ensureOrgBilling(authDb, orgId).catch(() => {});
  me.access = await accessInfoFor(authDb, orgId, {
    manager: roles.some((r) => r === "owner" || r === "admin"),
    timezone: org.timezone ?? null,
  });

  me.organizations = orgRows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    businessSector: row.businessSector ?? "",
    baseCurrency: row.baseCurrency ?? "",
    logoUrl: row.logoUrl ?? null,
    brandName: row.brandName ?? null,
    isActive: row.id === orgId,
  }));

  return me;
}

/**
 * DEVELOPMENT-ONLY helper: returns the verification URL for the signed-in
 * user's email.
 *
 * Available ONLY outside production (it is a hard 404 in production, where a
 * real provider or manual approval must be used). It never weakens the flow —
 * the URL is the same signed token a real mailbox would deliver; this merely
 * skips the mailbox leg, which a sandbox has no provider for. Non-production
 * records every outbound mail in the outbox (see src/server/email.ts), which
 * is how this endpoint reads the signed URL.
 */
export async function devVerificationLink(headers: Headers): Promise<{
  url: string;
}> {
  if (process.env.NODE_ENV === "production") {
    throw new ApiError(404, "NOT_FOUND", "Introuvable");
  }
  const auth = getAuth();
  const session = await auth.api.getSession({ headers });
  if (!session?.user) throw new ApiError(401, "UNAUTHORIZED", "Authentification requise");
  if (isVirtualEmail(session.user.email)) {
    // ADR-0016: phone accounts have no mailbox — no verification link can
    // ever be delivered. They are validated by the operator, not by mail.
    throw new ApiError(
      409,
      "PHONE_ACCOUNT",
      "Les comptes WhatsApp sont validés par l'équipe, pas par email.",
    );
  }
  if (session.user.emailVerified) {
    throw new ApiError(409, "ALREADY_VERIFIED", "Email déjà vérifié");
  }

  // Trigger a (re)send through the normal pipeline; non-production records
  // the signed URL in the in-memory outbox (see src/server/email.ts).
  await auth.api.sendVerificationEmail({
    body: { email: session.user.email },
    headers,
  });
  const mails = takeCapturedMails().filter(
    (m) => m.to.toLowerCase() === session.user.email.toLowerCase(),
  );
  const last = mails[mails.length - 1];
  if (!last) {
    throw new ApiError(500, "CAPTURE_FAILED", "Impossible de capter le courriel");
  }
  return { url: last.url };
}
