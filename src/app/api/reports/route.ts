import { handleApi } from "@/server/http";
import { reportsOverview } from "@/server/reports";

/**
 * GET /api/reports?period=day|week|month|all&branchId=
 *
 * Tableau de bord / BI complet : CA (jour/semaine/mois/total), ventes,
 * panier moyen, clients, bénéfice brut + marge, dépenses, valeur stock,
 * créances, top/flop produits, performance par boutique et par vendeur.
 *
 * Permission : `reports.view` (vérifiée dans le service).
 */
export const GET = handleApi(async (req) => {
  const params = new URL(req.url).searchParams;
  return reportsOverview(req.headers, params);
});
