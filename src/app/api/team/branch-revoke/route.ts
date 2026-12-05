import { handleApi, readJson } from "@/server/http";
import { revokeBranchAccess } from "@/server/team";

/** POST /api/team/branch-revoke — { branchId, userId }: retire l'accès à une succursale. */
export const POST = handleApi(async (req) => revokeBranchAccess(req.headers, await readJson(req)));
