import { handleApi } from "@/server/http";
import { pushPublicKey } from "@/server/notifications";

/** GET /api/push/key — clé publique VAPID (null si les notifications push ne sont pas configurées). */
export const GET = handleApi(async () => pushPublicKey());
