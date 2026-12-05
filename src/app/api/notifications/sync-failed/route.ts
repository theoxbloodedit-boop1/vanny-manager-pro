import { handleApi, readJson } from "@/server/http";
import { reportSyncFailure } from "@/server/notifications";

/** POST /api/notifications/sync-failed — { count, reason }: ventes hors-ligne refusées. */
export const POST = handleApi(async (req) => reportSyncFailure(req.headers, await readJson(req)));
