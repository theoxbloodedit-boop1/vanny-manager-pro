/**
 * PASSWORD RECOVERY — B1 of the launch audit (ADR-0014 §4.3, ADR-0016 §5).
 *
 * Two paths:
 *
 * 1. SELF-SERVE (email accounts, when real email delivery is configured):
 *    the public Better Auth endpoint `/api/auth/request-password-reset`
 *    mails a single-use, 1-hour link to /auth/nouveau-mot-de-passe.
 *
 * 2. ASSISTED (WhatsApp accounts — they have no mailbox — and email accounts
 *    while email delivery is off): the customer writes to VANNY on WhatsApp;
 *    the operator CALLS BACK the number on file to confirm identity (never
 *    asks for a password or a code), then issues a recovery link here.
 *    The link is the same Better Auth token (random, single-use, 1 hour);
 *    the operator sends it over WhatsApp to the number on file.
 *    Every issuance is written to the append-only `manual_approvals` ledger
 *    (operator = real session id, user, action, mandatory reason, time).
 *
 * Guard rails:
 *   - operator-only (session + fail-closed allowlist);
 *   - a link for ANOTHER platform operator is refused (no operator takeover);
 *   - capture is scoped to this request and this exact account
 *     (see reset-link-capture.ts) — no mail is sent in the assisted path;
 *   - the reset revokes all sessions of the account (auth config).
 */
import { defaultSupportPhone } from "../lib/contact";
import { eq } from "drizzle-orm";
import * as z from "zod";
import { getAuth } from "../auth";
import { getAuthDb } from "../auth/db";
import { buildResetPasswordLink } from "../auth/base-url";
import { manualApprovals, users } from "../db/schema/auth";
import { uuidv7 } from "../lib/uuid";
import { ApiError } from "./errors";
import { isAuthorizedPlatformOperator } from "./operator-token";
import { requireOperator } from "./phone-auth";
import { normalizePhone, PhoneError, phoneToVirtualEmail } from "./phone";
import { readCrmSettings } from "./platform-settings";
import { resetLinkCapture, type ResetLinkCapture } from "./reset-link-capture";

/** Audit action written to `manual_approvals` for an issued recovery link. */
export const RESET_LINK_ACTION = "password_reset_link";

/** Validity shown to people — must match `resetPasswordTokenExpiresIn`. */
export const RESET_LINK_TTL_MINUTES = 60;

const issueBody = z
  .object({
    phone: z.string().trim().min(5).max(32).optional(),
    email: z.string().trim().min(3).max(320).email().optional(),
    reason: z.string().trim().min(4).max(500),
  })
  .refine((b) => (b.phone ? 1 : 0) + (b.email ? 1 : 0) === 1, {
    message: "Fournir soit un numéro WhatsApp, soit une adresse email.",
  });

export interface IssuedResetLink {
  link: string;
  expiresAt: string;
  name: string;
  /** E.164 number on file (null for an email-only account). */
  phone: string | null;
  /** wa.me link pre-filled with the message — opens the operator's WhatsApp. */
  whatsappUrl: string | null;
  operationId: string;
}

/** Fixed, plain-French message sent to the customer with the link. */
export function resetLinkMessage(name: string, link: string): string {
  return (
    `Bonjour ${name}, voici votre lien VANNY pour choisir un nouveau mot de passe :\n\n` +
    `${link}\n\n` +
    `Il marche une seule fois, pendant ${RESET_LINK_TTL_MINUTES} minutes. ` +
    "Ne le partagez avec personne. L'équipe VANNY ne vous demandera jamais votre mot de passe."
  );
}

export async function operatorIssueResetLink(
  headers: Headers,
  raw: unknown,
): Promise<IssuedResetLink> {
  const body = issueBody.parse(raw);
  const { operatorId } = await requireOperator(headers);

  const db = getAuthDb();
  let lookupEmail: string;
  if (body.email) {
    lookupEmail = body.email.toLowerCase();
  } else {
    let e164: string;
    try {
      e164 = normalizePhone(body.phone ?? "");
    } catch (e) {
      if (e instanceof PhoneError) throw new ApiError(400, "INVALID_PHONE", e.message);
      throw e;
    }
    lookupEmail = phoneToVirtualEmail(e164);
  }

  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email, phone: users.phone })
    .from(users)
    .where(eq(users.email, lookupEmail))
    .limit(1);
  const target = rows[0];
  if (!target) {
    throw new ApiError(
      404,
      "NOT_FOUND",
      body.email ? "Aucun compte avec cet email." : "Aucun compte WhatsApp avec ce numéro.",
    );
  }
  if (isAuthorizedPlatformOperator(target.email)) {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Impossible de créer un lien pour un compte opérateur de la plateforme.",
    );
  }

  // Better Auth mints the token (same mechanism as the email reset); our
  // hook hands it back here instead of mailing it.
  const holder: ResetLinkCapture = { email: target.email };
  await resetLinkCapture.run(holder, () =>
    getAuth().api.requestPasswordReset({ body: { email: target.email } }),
  );
  if (!holder.token) {
    throw new ApiError(500, "RESET_LINK_FAILED", "Le lien n'a pas pu être créé. Réessayez.");
  }

  const operationId = uuidv7();
  const at = new Date();
  await db.insert(manualApprovals).values({
    id: uuidv7(),
    userId: target.id,
    operatorId,
    action: RESET_LINK_ACTION,
    reason: body.reason,
    operationId,
    createdAt: at,
  });

  const link = buildResetPasswordLink(holder.token);
  const digits = target.phone?.replace(/\D/g, "") ?? "";
  return {
    link,
    expiresAt: new Date(at.getTime() + RESET_LINK_TTL_MINUTES * 60_000).toISOString(),
    name: target.name,
    phone: target.phone,
    whatsappUrl: digits
      ? `https://wa.me/${digits}?text=${encodeURIComponent(resetLinkMessage(target.name, link))}`
      : null,
    operationId,
  };
}

/**
 * PUBLIC (no session): what the « mot de passe oublié » page needs.
 *   - supportPhone: the VANNY WhatsApp number set in the platform console
 *     (already shown to clients for payments/help — not a secret);
 *   - emailReset: true only when real email delivery is configured, so the
 *     page never promises an email that will not arrive.
 */
export async function getPublicSupportInfo(): Promise<{
  supportPhone: string;
  emailReset: boolean;
}> {
  let supportPhone = "";
  try {
    supportPhone = (await readCrmSettings()).settings.supportPhone;
  } catch {
    supportPhone = defaultSupportPhone();
  }
  const transport = process.env.MAIL_TRANSPORT ?? "none";
  const emailReset =
    transport === "resend" ||
    (process.env.NODE_ENV !== "production" && transport === "capture");
  return { supportPhone, emailReset };
}
