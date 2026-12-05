import { handleApi, readJson } from "@/server/http";
import { subscribePush, unsubscribePush } from "@/server/notifications";

/** POST: enregistre cet appareil pour les notifications push ; DELETE { endpoint }: le retire. */
export const POST = handleApi(async (req) => subscribePush(req.headers, await readJson(req)));
export const DELETE = handleApi(async (req) => unsubscribePush(req.headers, await readJson(req)));
