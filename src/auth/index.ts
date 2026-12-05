import { and, eq, inArray } from "drizzle-orm";
import { isClearedToAct } from "../server/signup-policy";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import { uuidv7 } from "../lib/uuid";
import { resolveBaseURL, resolveTrustedOrigins } from "./base-url";
import { sendPasswordResetEmail, sendVerificationEmail } from "../server/email";
import { orgAccessControl, orgRoles } from "../server/rbac/org-roles";
import {
  accounts,
  invitations,
  members,
  sessions,
  users,
  verifications,
} from "../db/schema/auth";
import { branchAccess, branches, organizations } from "../db/schema/org";
import { getAuthDb } from "./db";

/**
 * Audit F1 — organization-creation gate.
 *
 * The organization plugin exposes `POST /api/auth/organization/create`
 * directly. Without this gate any signed-in account — including an INERT
 * phone sign-up awaiting operator approval (ADR-0016) or an unverified email
 * account — could create an organization through that raw endpoint, become
 * its `owner`, and (owners being exempt from the approval-contingency check in
 * `authorize()`) use the whole product without ever being approved.
 *
 * Same rule as the onboarding gate (`runOnboarding`): email VERIFIED or
 * MANUALLY APPROVED. Read from the database, not from the session object, so
 * a revocation applies immediately. Fails closed on a missing user row.
 * `runOnboarding` goes through this hook too (it calls
 * `auth.api.createOrganization`), so the two paths cannot diverge.
 */
export async function canUserCreateOrganization(userId: string): Promise<boolean> {
  const rows = await getAuthDb()
    .select({ emailVerified: users.emailVerified, manuallyApproved: users.manuallyApproved })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const u = rows[0];
  return !!u && isClearedToAct(u);
}

/**
 * Better Auth instance (ADR-0002, ADR-0012).
 *
 * - Identity: email + password, sessions.
 * - Tenancy: the organization plugin owns `organization`/`member`/
 *   `invitation`. The organization table is our `organizations` table —
 *   one tenant root, no duplicated identity.
 * - Organization ids are UUIDv7: the `beforeCreateOrganization` hook
 *   supplies the id (Better Auth's own generator emits cuids, which would
 *   violate the `uuid` column type). The adapter runs the insert with
 *   `forceAllowId: true`, so the supplied id is honored.
 * - Org-management permissions (invite / role change / delete) are enforced
 *   by the plugin via `orgAccessControl` + `orgRoles` — a layer separate
 *   from the business permission matrix (src/server/rbac/permissions.ts).
 */
export function createAuth() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length === 0) {
    throw new Error(
      "Missing BETTER_AUTH_SECRET. Generate one: openssl rand -base64 48",
    );
  }
  return betterAuth({
    baseURL: resolveBaseURL(),
    // ADR-0012 follow-up (prod "Invalid origin", 2026-11-26): VERCEL_URL is
    // the deployment's subdomain, but the production domain
    // (APP_PRODUCTION_URL, e.g. https://vanny-manager-pro.vercel.app) is a
    // different ORIGIN. Better Auth trusts the baseURL origin by default and
    // these as ADDITIONAL trusted origins — sign-in works from the
    // production domain, every deployment URL, and self-hosted alike.
    trustedOrigins: resolveTrustedOrigins(),
    secret,
    database: drizzleAdapter(getAuthDb(), {
      provider: "pg",
      schema: {
        user: users,
        session: sessions,
        account: accounts,
        verification: verifications,
        organization: organizations,
        member: members,
        invitation: invitations,
      },
    }),
    // EMAIL VERIFICATION (ADR-0013). The org plugin hard-blocks listing and
    // accepting invitations unless the session's email is verified — a
    // security control we keep, not work around. The token is signed by
    // Better Auth and redeemed at /verify-email; only the delivery leg is
    // environment-dependent (see src/server/email.ts).
    emailVerification: {
      sendOnSignUp: true,
      expiresIn: 24 * 60 * 60, // 24h
      sendVerificationEmail,
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
      // Delivery leg (ADR-0013/0014): same transport split as verification —
      // none (default) / resend (optional) / capture (tests). The token in
      // `url` is signed by Better Auth and redeemed by the reset endpoint.
      sendResetPassword: sendPasswordResetEmail,
      // Reset links (email or operator-issued, ADR-0014 §4.3) live 1 hour and
      // are single-use (Better Auth consumes the verification row).
      resetPasswordTokenExpiresIn: 60 * 60,
      // A reset logs out every device: whoever had the old password (a
      // stolen phone, an ex-employee) loses access immediately.
      revokeSessionsOnPasswordReset: true,
    },
    plugins: [
      organization({
        creatorRole: "owner",
        // Audit F1: the raw /organization/create endpoint obeys the same
        // verified-or-approved rule as onboarding (see above).
        allowUserToCreateOrganization: (user) => canUserCreateOrganization(user.id),
        ac: orgAccessControl,
        roles: orgRoles,
        organizationLimit: 5,
        // ADR-0014: the plugin's built-in email-verification check on the
        // invitation actions is disabled so that a MANUALLY APPROVED user (no
        // verified email) can accept. We re-enforce the gate in our own accept
        // route as `emailVerified OR manuallyApproved` (RLS-scoped). The plugin
        // STILL enforces invitation-token validity, expiry, single-use,
        // recipient-email match, and permission control — the link's security
        // is unchanged. `list-user-invitations` remains email-gated (hard check).
        requireEmailVerificationOnInvitation: false,
        schema: {
          organization: {
            additionalFields: {
              businessSector: { type: "string", required: true },
              baseCurrency: { type: "string", required: true },
              timezone: { type: "string", required: false },
            },
          },
          invitation: {
            additionalFields: {
              branchIds: { type: "string", required: false },
              phone: { type: "string", required: false },
            },
          },
        },
        organizationHooks: {
          beforeCreateOrganization: async () => ({
            data: { id: uuidv7() },
          }),
          // Materialize branch grants when an invitation is accepted. The
          // invitation carries `branchIds` (JSON array); they are applied
          // here, scoped to the org, so an unaccepted invitation grants
          // nothing.
          afterAcceptInvitation: async ({ invitation, member, user, organization }) => {
            const raw = (invitation as { branchIds?: string }).branchIds;
            if (!raw) return;
            let branchIds: string[];
            try {
              branchIds = JSON.parse(raw) as string[];
            } catch {
              return;
            }
            if (!Array.isArray(branchIds) || branchIds.length === 0) return;
            const orgId = organization.id;
            const db = getAuthDb();
            // Confirm each branch belongs to this org before granting.
            const valid = await db
              .select({ id: branches.id })
              .from(branches)
              .where(and(eq(branches.orgId, orgId), inArray(branches.id, branchIds)));
            if (valid.length === 0) return;
            const validIds = new Set(valid.map((b) => b.id));
            await db.insert(branchAccess).values(
              branchIds
                .filter((id) => validIds.has(id))
                .map((branchId) => ({
                  id: uuidv7(),
                  orgId,
                  branchId,
                  userId: member.userId,
                  grantedBy: user.id,
                })),
            );
          },
        },
      }),
    ],
  });
}

let instance: ReturnType<typeof createAuth> | undefined;

/** Singleton for the running server (route handlers, server components). */
export function getAuth() {
  instance ??= createAuth();
  return instance;
}

/** Tests create isolated instances; reset between runs. */
export function resetAuth(): void {
  instance = undefined;
}
