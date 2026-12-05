import { handleApi, readJson } from "@/server/http";
import { createActivity, listActivities } from "@/server/catalog-engine";

/** GET /api/catalog/activities — activities of the company (products.view). */
export const GET = handleApi(async (req) => listActivities(req.headers));

/** POST /api/catalog/activities — create an activity from a sector template (categories.manage). */
export const POST = handleApi(async (req) => createActivity(req.headers, await readJson(req)));
