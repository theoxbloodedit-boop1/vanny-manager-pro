/** Application-level error with an HTTP status and a stable code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * True when `e` is a PostgreSQL unique violation on `constraint`. drizzle 0.45
 * wraps driver errors (DrizzleQueryError) and keeps the pg error in `cause`.
 */
export function isUniqueViolation(e: unknown, constraint: string): boolean {
  const cause = (e as { cause?: { code?: string; constraint?: string } } | null)?.cause;
  if (cause?.code === "23505" && cause.constraint === constraint) return true;
  const own = e as { code?: string; constraint?: string } | null;
  if (own?.code === "23505" && own.constraint === constraint) return true;
  return String(e).includes(constraint) || String(cause ?? "").includes(constraint);
}
