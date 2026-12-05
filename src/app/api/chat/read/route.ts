import { handleApi, readJson } from "@/server/http";
import { readChannel } from "@/server/chat";

/** POST /api/chat/read — { channel }: marque la discussion comme lue. */
export const POST = handleApi(async (req) => readChannel(req.headers, await readJson(req)));
