import { handleApi, readJson } from "@/server/http";
import { updateOrganizationTimezone } from "@/server/organization-settings";

export const PATCH = handleApi(async (req) => updateOrganizationTimezone(req.headers, await readJson(req)));
