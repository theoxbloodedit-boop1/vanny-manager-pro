import { handleApi, readJson } from "@/server/http";
import { listMessages, sendMessage } from "@/server/chat";

/** GET ?channel=&after= — messages ; POST { channel, body } — envoyer. */
export const GET = handleApi(async (req) => listMessages(req.headers, new URL(req.url).searchParams));
export const POST = handleApi(async (req) => sendMessage(req.headers, await readJson(req)));
