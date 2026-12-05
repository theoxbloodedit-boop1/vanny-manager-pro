import { handleApi, readJson } from "@/server/http";
import { getCreditTerm, setCreditTerm } from "@/server/receivables";

/** GET — default credit term (days). PUT { days } — owner/admin only. */
export const GET = handleApi(async (req) => getCreditTerm(req.headers));
export const PUT = handleApi(async (req) => setCreditTerm(req.headers, await readJson(req)));
