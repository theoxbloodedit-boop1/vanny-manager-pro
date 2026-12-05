import { handleApi, readJson } from "@/server/http";
import { markNotificationsRead } from "@/server/notifications";

/** POST /api/notifications/read — { ids?: uuid[], all?: true }. */
export const POST = handleApi(async (req) => markNotificationsRead(req.headers, await readJson(req)));
