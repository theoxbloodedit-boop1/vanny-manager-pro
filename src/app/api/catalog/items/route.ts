import { handleApi, readJson } from "@/server/http";
import { createItem } from "@/server/catalog-engine";

/** POST /api/catalog/items — wizard: create an item (+variants, packagings, recipe, initial stock) in ONE transaction. */
export const POST = handleApi(async (req) => createItem(req.headers, await readJson(req)));
