import { handleApi, readJson } from "@/server/http";
import { setMemberPermissions } from "@/server/team";

/** POST /api/team/permissions — { memberId, grants[], denies[] } (droits délégables uniquement). */
export const POST = handleApi(async (req) => setMemberPermissions(req.headers, await readJson(req)));
