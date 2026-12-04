import { NextResponse } from "next/server";
import { toHttpError } from "@/server/http";
import { getProductImage } from "@/server/catalog";
import { IMAGE_RESPONSE_SECURITY_HEADERS } from "@/server/images";

interface RouteCtx {
  params: Promise<{ id: string }>;
}

/**
 * GET /api/products/[id]/image — serve a product's photo as raw bytes.
 *
 * The catalogue list only returns a `hasImage` flag (never the full base64),
 * so images are fetched on demand. Authorization mirrors reading a product
 * (`products.view`); the response is a binary image with the right MIME type.
 *
 * Audit F2 (stored XSS): the Content-Type is the type DETECTED from the bytes,
 * and every response carries `Content-Security-Policy: default-src 'none';
 * sandbox` — opening the URL directly can never run script in the app origin,
 * even for a legacy SVG stored before raster-only uploads were enforced.
 */
export async function GET(req: Request, ctx: RouteCtx) {
  const { id } = await ctx.params;
  try {
    const { mime, bytes, filename } = await getProductImage(req.headers, id);
    return new Response(new Uint8Array(bytes), {
      headers: {
        ...IMAGE_RESPONSE_SECURITY_HEADERS,
        "Content-Type": mime,
        "Content-Disposition": `inline; filename="${filename}"`,
        "Cache-Control": "private, max-age=300",
      },
    });
  } catch (e) {
    const err = toHttpError(e);
    return NextResponse.json(
      { error: err.error, message: err.message },
      { status: err.status, headers: { ...IMAGE_RESPONSE_SECURITY_HEADERS } },
    );
  }
}
