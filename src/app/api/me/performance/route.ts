import { handleApi } from "@/server/http";
import { sellerPerformance } from "@/server/sales";

/**
 * GET /api/me/performance?period=day|week|month|all&branchId=
 *
 * Performance individuelle du vendeur connecté : CA total, ventes, panier
 * moyen, produits vendus, annulations, remboursements, objectif de CA et
 * taux de réalisation. C'est l'historique et le tableau de bord PERSONNELS.
 */
export const GET = handleApi(async (req) => {
  const params = new URL(req.url).searchParams;
  return sellerPerformance(req.headers, params);
});
