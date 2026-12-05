/**
 * ASSISTED RECOVERY (ADR-0014 §4.3) — link capture.
 *
 * When a platform operator issues a recovery link, we ask Better Auth to
 * create a normal reset token (`requestPasswordReset`: random, single-use,
 * expiring, stored hashed-by-lookup in `verification`). Better Auth then calls
 * our `sendResetPassword` hook. Inside the operator request ONLY, this
 * AsyncLocalStorage holder is set: the hook hands the token back to the
 * operator flow INSTEAD of mailing it. Outside of it (a public "mot de passe
 * oublié" request) the store is empty and the hook behaves normally — so the
 * public endpoint can never leak a token for anyone.
 *
 * No imports on purpose (email.ts and auth both depend on it → no cycle).
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface ResetLinkCapture {
  /** Only a token for exactly this account is captured. */
  readonly email: string;
  token?: string;
}

export const resetLinkCapture = new AsyncLocalStorage<ResetLinkCapture>();

/**
 * Called by the reset hook. Returns true when the token was captured for the
 * operator flow (→ the caller must NOT deliver any mail).
 */
export function captureResetToken(email: string, token: string): boolean {
  const holder = resetLinkCapture.getStore();
  if (!holder) return false;
  if (holder.email.toLowerCase() !== email.toLowerCase()) return false;
  holder.token = token;
  return true;
}
