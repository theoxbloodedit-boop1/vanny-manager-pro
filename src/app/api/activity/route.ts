import { handleApi } from "@/server/http";
import { listActivity } from "@/server/sections";
import { ApiError } from "@/server/errors";

/** GET /api/activity — journal append-only visible aux personnes habilitées. */
export const GET = handleApi(async (req) => listActivity(req.headers));

/** Client-supplied audit entries are deliberately rejected: audit events are written by trusted business transactions. */
export const POST = handleApi(async () => {
  throw new ApiError(405, "METHOD_NOT_ALLOWED", "Les entrées du journal sont générées par les actions métier.");
});
