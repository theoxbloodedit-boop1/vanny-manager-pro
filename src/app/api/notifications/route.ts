import { handleApi } from "@/server/http";
import { listNotifications } from "@/server/notifications";

/** GET /api/notifications?before=&limit= — ma cloche (0023). */
export const GET = handleApi(async (req) => listNotifications(req.headers, new URL(req.url).searchParams));
