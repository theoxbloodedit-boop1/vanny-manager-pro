import { handleApi } from "@/server/http";
import { listChannels } from "@/server/chat";

/** GET /api/chat — mes discussions (équipe, succursales, privées) + non-lus. */
export const GET = handleApi(async (req) => listChannels(req.headers));
