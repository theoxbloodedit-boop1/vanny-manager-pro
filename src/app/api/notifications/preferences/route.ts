import { handleApi, readJson } from "@/server/http";
import { NOTIFICATION_TYPES, setNotificationMutes } from "@/server/notifications";

/** GET: liste des types ; POST { mutes: string[] }: types que je ne veux plus recevoir. */
export const GET = handleApi(async () => ({ types: NOTIFICATION_TYPES }));
export const POST = handleApi(async (req) => setNotificationMutes(req.headers, await readJson(req)));
