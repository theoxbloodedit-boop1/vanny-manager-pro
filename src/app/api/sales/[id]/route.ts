import { handleApi, readJson } from "@/server/http";
import { cancelSale, refundSale } from "@/server/sales";

/**
 * /api/sales/[id] — annulation et remboursement d'une vente.
 *
 * PATCH /api/sales/[id]  Body: { action: "cancel" | "refund", reason?: string }
 *   - cancel  → vente annulée (statut `voided`), stock restauré, crédit reversed.
 *   - refund  → vente remboursée (statut `refunded`), stock restauré.
 *
 * Permissions : `sales.cancel` / `sales.refund` (vérifiées dans le service).
 */
export const PATCH = async (
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) => {
  const { id } = await params;
  const body = (await readJson(req)) as { action?: string; reason?: unknown };
  const action = body.action;
  // 0023 — optional reason (required by the UI), kept in the activity log.
  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 300) : undefined;
  if (action === "cancel") return handleApi((r) => cancelSale(r.headers, id, reason))(req);
  if (action === "refund") return handleApi((r) => refundSale(r.headers, id, reason))(req);
  return handleApi(() => {
    throw new Error("Action invalide : utilisez « cancel » ou « refund ».");
  })(req);
};
