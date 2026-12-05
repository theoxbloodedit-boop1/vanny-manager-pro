import { handleApi, readJson } from "@/server/http";
import { receiveStock } from "@/server/catalog-engine";

/** POST /api/catalog/receptions — quick supply reception (qty, cost, lot, supplier). */
export const POST = handleApi(async (req) => receiveStock(req.headers, await readJson(req)));
