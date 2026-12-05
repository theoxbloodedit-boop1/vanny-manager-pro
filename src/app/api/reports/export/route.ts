import { NextResponse } from "next/server";
import { exportReportWorkbook } from "@/server/data-export";
import { toHttpError } from "@/server/http";
import { XLSX_MIME } from "@/server/xlsx";

/**
 * GET /api/reports/export?period=day|week|month|year|all&branchId=
 * → the Excel file (.xlsx) of the Rapports scope. Permission `reports.view`
 * (checked in the service, branch-scoped).
 */
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function GET(req: Request): Promise<Response> {
  try {
    const { fileName, body } = await exportReportWorkbook(req.headers, new URL(req.url).searchParams);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        "Content-Type": XLSX_MIME,
        "Content-Disposition": `attachment; filename="${fileName}"`,
        "Content-Length": String(body.length),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (e) {
    const err = toHttpError(e);
    if (err.status >= 500) console.error("[api] export failed:", err.message, e);
    return NextResponse.json({ error: err.error, message: err.message }, { status: err.status });
  }
}
