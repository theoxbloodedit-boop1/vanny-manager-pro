import { handleApi, readJson } from "@/server/http";
import { updateVaultGoals } from "@/server/vault";

/** PATCH /api/vault/goals — set per-currency savings targets. */
export const PATCH = handleApi(async (req) =>
  updateVaultGoals(req.headers, await readJson(req)),
);
