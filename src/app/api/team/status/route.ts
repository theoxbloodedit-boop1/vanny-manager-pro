import { handleApi, readJson } from "@/server/http";
import { setMemberStatus } from "@/server/team";

/** POST /api/team/status — { memberId, status: active|suspended|removed, reason? }. */
export const POST = handleApi(async (req) => setMemberStatus(req.headers, await readJson(req)));
