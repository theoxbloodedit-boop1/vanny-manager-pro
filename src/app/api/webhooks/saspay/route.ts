import { NextResponse } from "next/server";
import { handleSasPayWebhook } from "@/server/subscription-checkout";

/**
 * POST /api/webhooks/saspay — called by SasPay (no session, no cookie).
 * Authenticated by the HMAC signature (X-Webhook-Signature / -Timestamp),
 * verified on the RAW body. The payload is only a wake-up call: payments are
 * re-verified with the SasPay API before anything is renewed.
 */
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request): Promise<Response> {
  try {
    const { status, body } = await handleSasPayWebhook(req);
    return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[saspay] webhook failed:", e instanceof Error ? e.message : e);
    // 500 → SasPay retries later; nothing was renewed half-way (transactions).
    return NextResponse.json({ error: "INTERNAL" }, { status: 500 });
  }
}
