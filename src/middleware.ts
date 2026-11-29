import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit } from "@/server/rate-limit";

/**
 * Middleware de protection : rate-limiting sur les API.
 *
 * Limite le débit par adresse IP + route (`/api/*`) à un nombre max de
 * requêtes par fenêtre (configurable via `RATE_LIMIT_WINDOW_MS` /
 * `RATE_LIMIT_MAX`). En cas de dépassement, retourne un 429 avec Retry-After.
 *
 * Désactivé sous `NODE_ENV === "test"` pour ne pas étrangler les suites d'intégration.
 */
export function middleware(req: NextRequest) {
  // Ne pas limiter les tests.
  if (process.env.NODE_ENV === "test") return NextResponse.next();

  const pathname = req.nextUrl.pathname ?? "";
  if (!pathname.startsWith("/api/")) return NextResponse.next();

  const forwarded = req.headers.get("x-forwarded-for");
  const ip =
    forwarded?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";

  const result = checkRateLimit(`${ip}:${pathname}`);
  if (!result.ok) {
    return NextResponse.json(
      {
        error: "rate_limited",
        message: "Trop de requêtes. Veuillez réessayer plus tard.",
      },
      {
        status: 429,
        headers: {
          "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)),
          "X-RateLimit-Limit": String(result.limit),
          "X-RateLimit-Remaining": "0",
        },
      },
    );
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/api/:path*"],
};
