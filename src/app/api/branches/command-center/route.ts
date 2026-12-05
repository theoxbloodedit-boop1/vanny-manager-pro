import { handleApi } from "@/server/http";
import { commandCenter } from "@/server/branch-staff";

/** GET /api/branches/command-center — consolidated view per branch (scoped to the caller). */
export const GET = handleApi(async (req) => commandCenter(req.headers));
