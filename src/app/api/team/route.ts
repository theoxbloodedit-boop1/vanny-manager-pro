import { handleApi } from "@/server/http";
import { teamOverview } from "@/server/team";

/** GET /api/team — statut, droits individuels, succursales de chaque membre (0023). */
export const GET = handleApi(async (req) => teamOverview(req.headers));
