import { handleApi, readJson } from "@/server/http";
import { cancelSale, refundSale } from "@/server/sales";

/**
 * /api/sales/[id] — annulation et remboursement d'une vente.
 *
 * PATCH /api/sales/[id]  Body: { action: "cancel" | "refund" }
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
  const body = (await readJson(req)) as { action?: string };
  const action = body.action;
  if (action === "cancel") return handleApi((r) => cancelSale(r.headers, id))(req);
  if (action === "refund") return handleApi((r) => refundSale(r.headers, id))(req);
  return handleApi(() => {
    throw new Error("Action invalide : utilisez « cancel » ou « refund ».");
  })(req);
};
