import { handleApi, readJson } from "@/server/http";
import { openCashSession } from "@/server/cash";
export const POST = handleApi(async (req) => openCashSession(req.headers, await readJson(req)));
