/**
 * Sign-up policy — who may create a business / act as an invited employee.
 *
 * OPEN (default, 2026-12-04): any signed-in account may create its own
 * business (15-day trial) and an employee who joined through the owner's
 * invitation works right away. Reason: VANNY sends no email by default
 * (MAIL_TRANSPORT=none), so the « verify your email » step blocked EVERY new
 * customer until an operator approved them by hand (seen in production).
 *   - The owner's invitation is the trust anchor for employees (ADR-0020); the
 *     owner can still suspend / remove an employee at any time (0023).
 *   - Tenant isolation (RLS), roles and permissions are unchanged.
 *   - The platform console still requires a VERIFIED staff email.
 *
 * STRICT (env SIGNUP_REQUIRES_APPROVAL=true): the former ADR-0014/0016 rule —
 * email VERIFIED or MANUALLY APPROVED by an operator, checked on every path,
 * revocation applies immediately.
 */
export function signupApprovalRequired(env: Record<string, string | undefined> = process.env): boolean {
  return (env.SIGNUP_REQUIRES_APPROVAL ?? "").trim().toLowerCase() === "true";
}

/** May this account create a business / act? (flags from the user row). */
export function isClearedToAct(flags: { emailVerified: boolean; manuallyApproved: boolean }): boolean {
  return !signupApprovalRequired() || flags.emailVerified || flags.manuallyApproved;
}
