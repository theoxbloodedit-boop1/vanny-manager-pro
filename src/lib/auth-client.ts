/**
 * Minimal browser-side auth client (Module A).
 *
 * Talks to the Better Auth HTTP surface (/api/auth/*). The session cookie is
 * httpOnly + SameSite=Lax: the browser sends it automatically, JavaScript
 * never reads it. Pages that need the session call GET /api/me, which is the
 * single place identity + active org + role are resolved server-side.
 */

export interface AuthResult {
  ok: boolean;
  error?: string;
}

async function call(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`/api/auth${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON response
  }
  return { status: res.status, json };
}

export async function signUpEmail(input: {
  name: string;
  email: string;
  password: string;
}): Promise<AuthResult> {
  const { status, json } = await call("/sign-up/email", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (status >= 400) {
    return { ok: false, error: String(json.message ?? "Inscription impossible") };
  }
  return { ok: true };
}

export async function signInEmail(input: {
  email: string;
  password: string;
}): Promise<AuthResult> {
  const { status, json } = await call("/sign-in/email", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (status >= 400) {
    return { ok: false, error: String(json.message ?? "Connexion impossible") };
  }
  return { ok: true };
}

/**
 * ADR-0016: sign in with a WhatsApp number. The session cookie is set by the
 * response, exactly like the email sign-in.
 */
export async function signInPhone(input: {
  phone: string;
  password: string;
}): Promise<AuthResult> {
  const { status, json } = await call("/sign-in/phone", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (status >= 400) {
    return { ok: false, error: String(json.message ?? "Connexion impossible") };
  }
  return { ok: true };
}

/**
 * ADR-0016: create an account with a WhatsApp number (no email required).
 * The account is validated by the team before it can be used.
 */
export async function signUpPhone(input: {
  name: string;
  phone: string;
  password: string;
}): Promise<AuthResult> {
  const { status, json } = await call("/sign-up/phone", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (status >= 400) {
    return { ok: false, error: String(json.message ?? "Inscription impossible") };
  }
  return { ok: true };
}

/**
 * B1 « Mot de passe oublié » (email accounts). Always answers the same way
 * whether the account exists or not (no account enumeration).
 */
export async function requestPasswordReset(email: string): Promise<AuthResult> {
  const { status, json } = await call("/request-password-reset", {
    method: "POST",
    body: JSON.stringify({ email: email.trim() }),
  });
  if (status === 429) {
    return { ok: false, error: "Trop de demandes. Attendez une minute puis réessayez." };
  }
  if (status >= 400) {
    return { ok: false, error: String(json.message ?? "Demande impossible") };
  }
  return { ok: true };
}

/** Set a new password with the single-use token from the link. */
export async function resetPassword(input: {
  token: string;
  newPassword: string;
}): Promise<AuthResult & { expired?: boolean }> {
  const { status, json } = await call("/reset-password", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (status >= 400) {
    const code = String(json.code ?? "");
    if (code === "INVALID_TOKEN" || code === "USER_NOT_FOUND") {
      return { ok: false, expired: true, error: "Ce lien a expiré ou a déjà servi." };
    }
    if (code === "PASSWORD_TOO_SHORT") {
      return { ok: false, error: "Mot de passe trop court : 8 caractères minimum." };
    }
    if (code === "PASSWORD_TOO_LONG") {
      return { ok: false, error: "Mot de passe trop long." };
    }
    if (status === 429) {
      return { ok: false, error: "Trop d’essais. Attendez une minute puis réessayez." };
    }
    return { ok: false, error: String(json.message ?? "Changement impossible") };
  }
  return { ok: true };
}

/** Public support info (VANNY WhatsApp + whether email reset works). */
/** Re-send the real verification email (only useful when email delivery is on). */
export async function resendVerificationEmail(email: string): Promise<AuthResult> {
  const { status, json } = await call("/send-verification-email", {
    method: "POST",
    body: JSON.stringify({ email, callbackURL: "/post-auth" }),
  });
  if (status >= 400) return { ok: false, error: String(json.message ?? "Envoi impossible") };
  return { ok: true };
}

export async function fetchSupportInfo(): Promise<{ supportPhone: string; emailReset: boolean }> {
  try {
    const res = await fetch("/api/public/support", { cache: "no-store" });
    if (!res.ok) return { supportPhone: "", emailReset: false };
    const j = (await res.json()) as { supportPhone?: string; emailReset?: boolean };
    return { supportPhone: j.supportPhone ?? "", emailReset: j.emailReset === true };
  } catch {
    return { supportPhone: "", emailReset: false };
  }
}

/** wa.me link to VANNY support, pre-filled. Null when no number is set. */
export function supportWhatsAppUrl(supportPhone: string, message: string): string | null {
  let digits = supportPhone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = `243${digits.slice(1)}`;
  if (digits.length < 9) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`;
}

/**
 * Runtime caches (Serwist defaultCache) that can hold user-specific responses
 * (/api/*, pages, RSC payloads). Static assets and the precache are kept.
 */
const USER_CACHE_NAMES = /^(apis|others|pages|pages-rsc|pages-rsc-prefetch|next-data|cross-origin)$/;

/** Audit F3: drop cached API/page responses so the next person on this device sees nothing of the previous one. */
export async function purgeUserCaches(): Promise<void> {
  if (typeof caches === "undefined") return;
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => USER_CACHE_NAMES.test(n)).map((n) => caches.delete(n)));
  } catch {
    // Cache Storage unavailable (private mode, old browser): nothing to purge.
  }
}

/**
 * Sign out, purge user caches, then hard-reload to /auth. The full reload wipes
 * the in-memory React Query cache (identity, role, org) so a shared shop phone
 * never shows the previous user's data or routes the next user by the old role.
 * The offline sales queue is per user (localStorage key includes the user id)
 * and is intentionally kept: it syncs when that user signs in again.
 */
export async function signOut(): Promise<void> {
  try {
    await call("/sign-out", { method: "POST", body: "{}" });
  } finally {
    await purgeUserCaches();
    if (typeof window !== "undefined") window.location.replace("/auth");
  }
}
