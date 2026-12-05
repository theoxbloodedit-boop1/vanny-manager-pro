/**
 * SasPay client (https://docs.saspay.me) — server-side only.
 *
 * Scope used by VANNY: hosted checkout (POST /checkout-sessions/), session
 * status, payment verification, webhook signature. Nothing else (no payout:
 * VANNY never sends money with this key).
 *
 * Safety rules taken from the provider documentation:
 *   - Sandbox vs live is decided by the BASE URL, never by the key prefix
 *     (a `sk_test_` key called on the live URL moves real money). We
 *     therefore require an explicit SASPAY_ENV and refuse a key whose prefix
 *     contradicts it — a misconfiguration fails closed (feature disabled).
 *   - The secret key never reaches the browser (this module is server-only).
 *   - Webhooks: HMAC-SHA256 over `${timestamp}.${rawBody}`, lowercase hex,
 *     timestamp within ±5 minutes, constant-time comparison, computed on the
 *     RAW body (never on re-serialized JSON).
 *   - A webhook is a wake-up call only: the state is always re-read from the
 *     API (GET …/status/, GET /payments/{id}/verify/) before money counts.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type SasPayEnv = "live" | "sandbox";

export const SASPAY_BASE_URLS: Record<SasPayEnv, string> = {
  live: "https://api.saspay.me/api/v1",
  sandbox: "https://sandbox-api.saspay.me/api/v1",
};

export interface SasPayConfig {
  env: SasPayEnv;
  baseUrl: string;
  apiKey: string;
  /** null = webhooks not configured (polling on return still works). */
  webhookSecret: string | null;
}

export type ConfigProblem = "missing" | "bad_env" | "key_env_mismatch";

/**
 * Read and validate the configuration. Returns `{ config }` or `{ problem }`;
 * never throws, never returns a half-valid config.
 */
export function readSasPayConfig(
  env: Record<string, string | undefined> = process.env,
): { config: SasPayConfig; problem?: undefined } | { config?: undefined; problem: ConfigProblem } {
  const apiKey = (env.SASPAY_API_KEY ?? "").trim();
  const which = (env.SASPAY_ENV ?? "").trim().toLowerCase();
  if (!apiKey || !which) return { problem: "missing" };
  if (which !== "live" && which !== "sandbox") return { problem: "bad_env" };
  if ((which === "live" && apiKey.startsWith("sk_test_")) || (which === "sandbox" && apiKey.startsWith("sk_live_"))) {
    return { problem: "key_env_mismatch" };
  }
  // Test-only override (fake provider in integration tests). Ignored in
  // production builds so a stray variable can never redirect real payments.
  const override = (env.SASPAY_API_BASE_OVERRIDE ?? "").trim();
  const baseUrl = override && env.NODE_ENV !== "production" ? override.replace(/\/+$/, "") : SASPAY_BASE_URLS[which];
  const secret = (env.SASPAY_WEBHOOK_SECRET ?? "").trim();
  return { config: { env: which, baseUrl, apiKey, webhookSecret: secret || null } };
}

// ---------------------------------------------------------------------------
// Money: decimal strings ⇄ integer minor units, without floating point.
// USD minor = cents; CDF minor = whole francs (VANNY convention, src/lib/money).
// ---------------------------------------------------------------------------

export type PayCurrency = "USD" | "CDF";

/** 2500 USD-cents → "25.00"; 75000 FC → "75000.00" (SasPay wants 2 decimals). */
export function minorToDecimal(minor: number, currency: PayCurrency): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new Error("invalid amount");
  if (currency === "CDF") return `${minor}.00`;
  const s = String(minor).padStart(3, "0");
  return `${s.slice(0, -2)}.${s.slice(-2)}`;
}

/** "25.00" USD → 2500; "75000.00" CDF → 75000. null when not exact/invalid. */
export function decimalToMinor(value: unknown, currency: PayCurrency): number | null {
  const s = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  const m = /^(\d{1,15})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return null;
  const int = m[1]!;
  const frac = (m[2] ?? "").padEnd(6, "0");
  if (currency === "CDF") {
    if (/[^0]/.test(frac)) return null; // fractions of a franc do not exist here
    return Number(int);
  }
  if (/[^0]/.test(frac.slice(2))) return null; // sub-cent → not an exact match
  const n = Number(int) * 100 + Number(frac.slice(0, 2));
  return Number.isSafeInteger(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Webhook signature
// ---------------------------------------------------------------------------

export const WEBHOOK_TOLERANCE_SECONDS = 300;

export function signWebhook(secret: string, timestamp: string, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

export function verifyWebhookSignature(input: {
  rawBody: string;
  signature: string | null;
  timestamp: string | null;
  secret: string;
  nowMs?: number;
}): boolean {
  const { rawBody, signature, timestamp, secret } = input;
  if (!signature || !timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  const now = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(now - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS) return false;
  const given = signature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = signWebhook(secret, timestamp, rawBody);
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export class SasPayError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "SasPayError";
    this.status = status;
    this.code = code;
  }
}

const TIMEOUT_MS = 15_000;

async function call<T>(
  config: SasPayConfig,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(`${config.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal: ctrl.signal,
      cache: "no-store",
    });
  } catch (e) {
    // Timeout / network: the request MAY have succeeded on their side.
    throw new SasPayError(0, "network", e instanceof Error && e.name === "AbortError" ? "timeout" : "network error");
  } finally {
    clearTimeout(timer);
  }
  const json = (await res.json().catch(() => null)) as
    | { success?: boolean; data?: unknown; error?: { message?: unknown; code?: unknown } | Record<string, unknown> }
    | null;
  const ok = res.ok && (json?.success ?? true) !== false;
  if (!ok) {
    // Seen in production: { error: { detail: "Clé API invalide." }, code: 401 }
    const err = (json?.error ?? {}) as { message?: unknown; code?: unknown; detail?: unknown };
    const code =
      typeof err.code === "string"
        ? err.code
        : res.status === 401
          ? "authentication_failed"
          : res.status === 403
            ? "forbidden"
            : res.status === 400
              ? "validation"
              : `http_${res.status}`;
    // Validation errors are { field: [msg] }: keep field NAMES only (no echo of values).
    const message =
      typeof err.message === "string"
        ? err.message
        : typeof err.detail === "string"
          ? err.detail
          : json?.error
            ? `invalid: ${Object.keys(json.error).join(", ")}`
            : `HTTP ${res.status}`;
    throw new SasPayError(res.status, code, message.slice(0, 300));
  }
  // Envelope { success, data, code } — some public endpoints return raw data.
  return (json && typeof json === "object" && "data" in json ? json.data : json) as T;
}

export interface CheckoutSession {
  id: string;
  checkout_url: string;
  status: string;
}

export interface CreateCheckoutInput {
  amountMinor: number;
  currency: PayCurrency;
  description: string;
  /** ISO-2 to preselect on the payment page (CD = francs, XC = "RDC (USD)"). */
  country?: string | undefined;
  customerEmail: string;
  customerName: string;
  customerPhone?: string | undefined;
  returnUrl: string;
  metadata: Record<string, string>;
  feeChargeMode?: "ADD_ON" | "DEDUCTED" | undefined;
  expiresAt?: Date | undefined;
}

export function createCheckoutSession(config: SasPayConfig, input: CreateCheckoutInput, fetchImpl?: typeof fetch) {
  return call<CheckoutSession>(
    config,
    "POST",
    "/checkout-sessions/",
    {
      amount: minorToDecimal(input.amountMinor, input.currency),
      currency: input.currency,
      description: input.description.slice(0, 200),
      ...(input.country ? { country: input.country } : {}),
      customer_email: input.customerEmail,
      customer_name: input.customerName.slice(0, 120),
      ...(input.customerPhone ? { customer_phone: input.customerPhone } : {}),
      return_url: input.returnUrl,
      metadata: input.metadata,
      ...(input.feeChargeMode ? { fee_charge_mode: input.feeChargeMode } : {}),
      ...(input.expiresAt ? { expires_at: input.expiresAt.toISOString() } : {}),
    },
    fetchImpl,
  );
}

export interface CheckoutStatus {
  id: string;
  status: "PENDING" | "PAID" | "EXPIRED" | "CANCELLED" | string;
  transaction_id: string | null;
  transaction_status: "PENDING" | "SUCCESS" | "FAILED" | "CANCELLED" | string | null;
  transaction_reference: string | null;
}

export function getCheckoutStatus(config: SasPayConfig, sessionId: string, fetchImpl?: typeof fetch) {
  return call<CheckoutStatus>(config, "GET", `/checkout-sessions/${encodeURIComponent(sessionId)}/status/`, undefined, fetchImpl);
}

export interface VerifiedPayment {
  id: string;
  reference: string;
  status: "PENDING" | "SUCCESS" | "FAILED" | "CANCELLED" | string;
  requested_amount: string;
  net_amount: string;
  debited_amount?: string;
  currency: string;
  flow_direction?: string;
}

export function verifyPayment(config: SasPayConfig, paymentId: string, fetchImpl?: typeof fetch) {
  return call<VerifiedPayment>(config, "GET", `/payments/${encodeURIComponent(paymentId)}/verify/`, undefined, fetchImpl);
}
