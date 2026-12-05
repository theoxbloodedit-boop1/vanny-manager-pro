import { handleApi, readJson } from "@/server/http";
import { setPosMode } from "@/server/team";

/** PATCH /api/organization/pos-mode — { posMode: free|simple|expert } (propriétaire). */
export const PATCH = handleApi(async (req) => setPosMode(req.headers, await readJson(req)));
