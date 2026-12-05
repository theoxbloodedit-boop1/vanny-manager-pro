import { handleApi } from "@/server/http";
import { lookupBarcode } from "@/server/catalog-engine";

/** GET /api/catalog/barcode?code= — exact barcode lookup (product, variant or packaging). */
export const GET = handleApi(async (req) => lookupBarcode(req.headers, new URL(req.url).searchParams));
