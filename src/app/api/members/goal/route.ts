import { handleApi, readJson } from "@/server/http";
import { updateSellerGoal } from "@/server/members";

/**
 * PATCH /api/members/goal — fixe l'objectif de CA individuel d'un vendeur.
 * Réservé au propriétaire/admin (permission `members.manage`).
 * Body : { memberId, goalMinor } — goalMinor en minor units (0 = aucun objectif).
 */
export const PATCH = handleApi(async (req) =>
  updateSellerGoal(req.headers, await readJson(req)),
);
