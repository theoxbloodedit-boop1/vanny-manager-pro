import { handleApi, readJson } from "@/server/http";
import { operatorIssueResetLink } from "@/server/password-recovery";

/**
 * Assisted recovery (ADR-0014 §4.3) — operator-only.
 * POST { phone | email, reason } → a single-use 1-hour reset link to send
 * over WhatsApp to the number on file. Audited in `manual_approvals`.
 */
export const POST = handleApi(async (req) =>
  operatorIssueResetLink(req.headers, await readJson(req)),
);
