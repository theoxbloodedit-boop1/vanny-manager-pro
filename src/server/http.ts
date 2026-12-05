import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { ApiError } from "./errors";
import { AuthorizationError } from "./rbac/authorize";

/**
 * HTTP layer for the modular monolith (Module A).
 *
 * Route handlers stay one-liners: they translate (req) into a service call.
 * ALL error mapping lives here, so a service can throw domain errors
 * (ApiError, AuthorizationError, Better Auth APIError, ZodError) without
 * knowing anything about HTTP.
 */

export interface HttpErrorInfo {
  status: number;
  error: string;
  message: string;
}

/** Map any thrown value to a safe HTTP error envelope. */
export function toHttpError(e: unknown): HttpErrorInfo {
  if (e instanceof ApiError) {
    return { status: e.status, error: e.code, message: e.message };
  }
  if (e instanceof AuthorizationError) {
    return { status: e.status, error: e.reason, message: e.message };
  }
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const where = first?.path?.join(".") || "données";
    const detail = first?.message ? ` : ${first.message}` : "";
    return {
      status: 400,
      error: "VALIDATION",
      message: `Données invalides sur ${where}.${detail}`,
    };
  }

  // Better Auth / better-call errors: { statusCode, body: { code, message } }.
  if (e && typeof e === "object") {
    const obj = e as {
      name?: unknown;
      statusCode?: unknown;
      message?: unknown;
      body?: { code?: unknown; message?: unknown };
    };
    if (typeof obj.statusCode === "number" && obj.statusCode >= 400) {
      return {
        status: obj.statusCode,
        error:
          typeof obj.body?.code === "string" ? obj.body.code : "ERROR",
        message:
          typeof obj.body?.message === "string"
            ? obj.body.message
            : typeof obj.message === "string"
              ? obj.message
              : "Request failed.",
      };
    }
    if (obj.name === "BetterAuthError") {
      return {
        status: 400,
        error: "AUTH",
        message:
          typeof obj.message === "string"
            ? obj.message
            : "Authentication error.",
      };
    }
  }

  // Unknown → generic 500. Never leak data to the client: only a short
  // diagnostic reference (error class + schema identifier), enough for the
  // support to find the cause from a simple screenshot.
  return {
    status: 500,
    error: "INTERNAL",
    message: `Le serveur a rencontré un problème. Rien n'a été enregistré. Réessayez dans un instant ; si cela continue, envoyez cette référence au support : ${diagnosticRef(e)}`,
  };
}

/**
 * Short, data-free reference for a 5xx: "PG-42703 qty_base · 3F9K2A".
 * - Postgres errors: SQLSTATE + the quoted schema identifier (table, column,
 *   constraint) from the message — never values, never row data.
 * - Other errors: the error class name (TypeError…).
 * The trailing random tag correlates the screenshot with the server log line.
 */
export function diagnosticRef(e: unknown): string {
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  // Database unreachable / waking up (Neon scale-to-zero, network): say so.
  for (let c: unknown = e, d = 0; d < 5 && c && typeof c === "object"; d++) {
    const m = (c as { message?: unknown }).message;
    const code = (c as { code?: unknown }).code;
    if (
      (typeof m === "string" && /timeout exceeded when trying to connect|Connection terminated|connect ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(m)) ||
      (typeof code === "string" && /^(ETIMEDOUT|ECONNREFUSED|ENOTFOUND|ECONNRESET)$/.test(code))
    ) {
      return `DB-CONNEXION · ${tag}`;
    }
    c = (c as { cause?: unknown }).cause;
  }
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    const o = cur as { code?: unknown; message?: unknown; constraint?: unknown; table?: unknown; column?: unknown; cause?: unknown };
    if (typeof o.code === "string" && /^[0-9A-Z]{5}$/.test(o.code)) {
      const msg = typeof o.message === "string" ? o.message : "";
      const ident =
        (typeof o.constraint === "string" && o.constraint) ||
        (typeof o.column === "string" && o.column) ||
        msg.match(/"([A-Za-z0-9_.]{1,63})"/)?.[1] ||
        msg.match(/permission denied for (?:table|relation|view|sequence|function|schema) ([A-Za-z0-9_.]{1,63})/)?.[1] ||
        (typeof o.table === "string" && o.table) ||
        "";
      return `PG-${o.code}${ident ? ` ${ident}` : ""} · ${tag}`;
    }
    cur = o.cause;
  }
  const name = e instanceof Error ? e.name : typeof e;
  return `${name === "Error" ? "ERR" : name} · ${tag}`;
}

/**
 * Wrap a request handler: JSON-in / JSON-out, uniform error envelope
 * `{ error, message }`, 5xx logged server-side only.
 */
export function handleApi(
  fn: (req: Request) => Promise<unknown>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      const result = await fn(req);
      return NextResponse.json(result ?? { ok: true });
    } catch (e) {
      const err = toHttpError(e);
      if (err.status >= 500) console.error("[api] unhandled:", req.method, new URL(req.url).pathname, err.message, e);
      return NextResponse.json(
        { error: err.error, message: err.message },
        { status: err.status },
      );
    }
  };
}

/**
 * Like `handleApi`, but the service may return a full `Response` (e.g. a
 * Better Auth session response whose Set-Cookie must reach the browser
 * verbatim — ADR-0016 phone sign-up/sign-in). Errors map identically.
 */
export function handleAuthApi(
  fn: (req: Request) => Promise<unknown>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      const result = await fn(req);
      if (result instanceof Response) return result;
      return NextResponse.json(result ?? { ok: true });
    } catch (e) {
      const err = toHttpError(e);
      if (err.status >= 500) console.error("[api] unhandled:", req.method, new URL(req.url).pathname, err.message, e);
      return NextResponse.json(
        { error: err.error, message: err.message },
        { status: err.status },
      );
    }
  };
}

/** Read an optional JSON body; malformed JSON → null (let the schema reject). */
export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}
