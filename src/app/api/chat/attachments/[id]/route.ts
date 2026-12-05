import { NextResponse } from "next/server";
import { toHttpError } from "@/server/http";
import { getAttachment } from "@/server/chat";
import { ATTACHMENT_RESPONSE_SECURITY_HEADERS, contentDisposition } from "@/server/chat-attachments";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/chat/attachments/[id] — bytes of one chat attachment (0025).
 * Same access rule as reading the conversation. Content-Type = type detected
 * from the bytes at upload; documents are always downloaded (attachment),
 * photos and voice notes are shown inline; CSP sandbox + nosniff on every
 * response so nothing can execute in the app origin.
 */
export async function GET(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  try {
    const a = await getAttachment(req.headers, id);
    return new Response(new Uint8Array(a.bytes), {
      headers: {
        ...ATTACHMENT_RESPONSE_SECURITY_HEADERS,
        "Content-Type": a.mime.startsWith("text/") ? `${a.mime}; charset=utf-8` : a.mime,
        "Content-Disposition": contentDisposition(a.kind, a.fileName),
        "Content-Length": String(a.bytes.length),
        "Cache-Control": "private, max-age=86400, immutable",
      },
    });
  } catch (e) {
    const err = toHttpError(e);
    return NextResponse.json(
      { error: err.error, message: err.message },
      { status: err.status, headers: { ...ATTACHMENT_RESPONSE_SECURITY_HEADERS } },
    );
  }
}
