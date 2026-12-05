import { handleApi } from "@/server/http";
import { testNotification } from "@/server/notifications";

/** POST /api/notifications/test — m'envoie une notification de test (cloche + push). */
export const POST = handleApi(async (req) => testNotification(req.headers));
