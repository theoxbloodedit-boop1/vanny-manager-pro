import { handleApi, readJson } from "@/server/http";
import { updateCrmSettings } from "@/server/platform-crm";

/** POST /api/platform/crm/settings — prices, trial, grace period, support contact. Platform-admin only. */
export const POST = handleApi(async (req) => updateCrmSettings(req.headers, await readJson(req)));
