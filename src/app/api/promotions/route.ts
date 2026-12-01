import { handleApi, readJson } from "@/server/http";
import { createPromotion, listActivePromotions, listPromotions } from "@/server/promotions";
export const GET = handleApi(async (req) => new URL(req.url).searchParams.get("active") === "1" ? listActivePromotions(req.headers, new URL(req.url).searchParams.get("currency") === "USD" ? "USD" : "CDF") : listPromotions(req.headers));
export const POST = handleApi(async (req) => createPromotion(req.headers, await readJson(req)));
