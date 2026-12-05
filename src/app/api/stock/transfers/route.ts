import * as z from "zod";
import { handleApi, readJson } from "@/server/http";
import { cancelTransfer, listTransfers, receiveTransfer, shipTransfer } from "@/server/inventory";

/** GET /api/stock/transfers?branchId= — transfers visible to the caller. */
export const GET = handleApi(async (req) => listTransfers(req.headers, new URL(req.url).searchParams));

/** POST /api/stock/transfers — ship (step 1). Body: { fromBranchId, toBranchId, items, note?, idempotencyKey? }. */
export const POST = handleApi(async (req) => shipTransfer(req.headers, await readJson(req)));

const actionBody = z.object({ id: z.string().uuid(), action: z.enum(["receive", "cancel"]) }).strict();

/** PATCH /api/stock/transfers — step 2. Body: { id, action: "receive" | "cancel" }. */
export const PATCH = handleApi(async (req) => {
  const { id, action } = actionBody.parse(await readJson(req));
  return action === "receive" ? receiveTransfer(req.headers, { id }) : cancelTransfer(req.headers, { id });
});
