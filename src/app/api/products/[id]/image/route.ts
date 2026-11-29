import { NextResponse } from "next/server";
import { toHttpError } from "@/server/http";
import { getProductImage } from "@/server/catalog";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/products/[id]/image — serve a product's photo as raw bytes.
 *
 * The catalogue list only returns a `hasImage` flag (never the full base64),
 * so images are fetched on demand. Authorization mirrors reading a product
 * (`products.view`); the response is a binary image with the right MIME type.
 */
export async function GET(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  try {
    const { mime, bytes } = await getProductImage(req.headers, id);
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": mime,
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    const err = toHttpError(e);
    return NextResponse.json(
      { error: err.error, message: err.message },
      { status: err.status },
    );
  }
}
