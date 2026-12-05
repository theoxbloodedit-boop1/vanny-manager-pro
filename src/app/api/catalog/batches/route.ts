import { handleApi } from "@/server/http";
import { listBatches } from "@/server/catalog-engine";

/** GET /api/catalog/batches?productId=&branchId= — lots with stock and expiry status. */
export const GET = handleApi(async (req) => listBatches(req.headers, new URL(req.url).searchParams));
