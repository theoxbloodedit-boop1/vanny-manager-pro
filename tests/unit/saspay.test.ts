import { describe, expect, it } from "vitest";
import {
  createCheckoutSession,
  decimalToMinor,
  minorToDecimal,
  readSasPayConfig,
  SasPayError,
  signWebhook,
  verifyWebhookSignature,
} from "../../src/server/saspay";

describe("SasPay config", () => {
  it("needs a key and an explicit environment", () => {
    expect(readSasPayConfig({}).problem).toBe("missing");
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_live_x" }).problem).toBe("missing");
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_live_x", SASPAY_ENV: "prod" }).problem).toBe("bad_env");
  });
  it("refuses a test key on live and a live key on sandbox", () => {
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_test_x", SASPAY_ENV: "live" }).problem).toBe("key_env_mismatch");
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_live_x", SASPAY_ENV: "sandbox" }).problem).toBe("key_env_mismatch");
  });
  it("the environment chooses the base URL", () => {
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_live_x", SASPAY_ENV: "live" }).config?.baseUrl).toBe("https://api.saspay.me/api/v1");
    expect(readSasPayConfig({ SASPAY_API_KEY: "sk_test_x", SASPAY_ENV: "sandbox" }).config?.baseUrl).toBe("https://sandbox-api.saspay.me/api/v1");
  });
  it("the test override is ignored in production", () => {
    const base = { SASPAY_API_KEY: "sk_live_x", SASPAY_ENV: "live", SASPAY_API_BASE_OVERRIDE: "http://127.0.0.1:9/api/v1/" };
    expect(readSasPayConfig({ ...base, NODE_ENV: "test" }).config?.baseUrl).toBe("http://127.0.0.1:9/api/v1");
    expect(readSasPayConfig({ ...base, NODE_ENV: "production" }).config?.baseUrl).toBe("https://api.saspay.me/api/v1");
  });
});

describe("money without floating point", () => {
  it("minor → decimal string", () => {
    expect(minorToDecimal(2500, "USD")).toBe("25.00");
    expect(minorToDecimal(7, "USD")).toBe("0.07");
    expect(minorToDecimal(50000, "CDF")).toBe("50000.00");
  });
  it("decimal string → minor, exact or null", () => {
    expect(decimalToMinor("25.00", "USD")).toBe(2500);
    expect(decimalToMinor("25", "USD")).toBe(2500);
    expect(decimalToMinor("0.1", "USD")).toBe(10);
    expect(decimalToMinor("25.005", "USD")).toBeNull();
    expect(decimalToMinor("50000.00", "CDF")).toBe(50000);
    expect(decimalToMinor("50000.50", "CDF")).toBeNull();
    expect(decimalToMinor("abc", "USD")).toBeNull();
    expect(decimalToMinor("-5", "USD")).toBeNull();
  });
});

describe("webhook signature", () => {
  const secret = "whsec_test";
  const body = '{"event":"transaction.success","data":{"id":"t1"}}';
  const now = 1_800_000_000_000;
  const ts = String(now / 1000);
  it("accepts a valid signature computed on the raw body", () => {
    const sig = signWebhook(secret, ts, body);
    expect(verifyWebhookSignature({ rawBody: body, signature: sig, timestamp: ts, secret, nowMs: now })).toBe(true);
    expect(verifyWebhookSignature({ rawBody: body, signature: sig.toUpperCase(), timestamp: ts, secret, nowMs: now })).toBe(true);
  });
  it("rejects a modified body, a wrong secret, a missing header", () => {
    const sig = signWebhook(secret, ts, body);
    expect(verifyWebhookSignature({ rawBody: body + " ", signature: sig, timestamp: ts, secret, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ rawBody: body, signature: signWebhook("other", ts, body), timestamp: ts, secret, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ rawBody: body, signature: null, timestamp: ts, secret, nowMs: now })).toBe(false);
    expect(verifyWebhookSignature({ rawBody: body, signature: "zz", timestamp: ts, secret, nowMs: now })).toBe(false);
  });
  it("rejects a replay older than 5 minutes (or too far in the future)", () => {
    const old = String(now / 1000 - 301);
    expect(verifyWebhookSignature({ rawBody: body, signature: signWebhook(secret, old, body), timestamp: old, secret, nowMs: now })).toBe(false);
    const future = String(now / 1000 + 301);
    expect(verifyWebhookSignature({ rawBody: body, signature: signWebhook(secret, future, body), timestamp: future, secret, nowMs: now })).toBe(false);
  });
});

describe("HTTP client", () => {
  const config = { env: "sandbox" as const, baseUrl: "https://example.invalid/api/v1", apiKey: "sk_test_k", webhookSecret: null };
  const input = {
    amountMinor: 2500,
    currency: "USD" as const,
    description: "VANNY Pro",
    customerEmail: "a@b.cd",
    customerName: "Alice",
    returnUrl: "https://app.test/abonnement?paiement=1",
    metadata: { vanny_checkout_id: "1" },
    feeChargeMode: "DEDUCTED" as const,
  };
  it("sends a decimal amount, the bearer key and the fee mode; unwraps the envelope", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fake = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify({ success: true, code: 201, data: { id: "cs_1", checkout_url: "https://sandbox-checkout.saspay.me/x", status: "PENDING" } }), { status: 201 });
    }) as unknown as typeof fetch;
    const r = await createCheckoutSession(config, input, fake);
    expect(r.id).toBe("cs_1");
    expect(seen!.url).toBe("https://example.invalid/api/v1/checkout-sessions/");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer sk_test_k");
    const sent = JSON.parse(String(seen!.init.body));
    expect(sent).toMatchObject({ amount: "25.00", currency: "USD", fee_charge_mode: "DEDUCTED", customer_email: "a@b.cd" });
  });
  it("maps the error envelope to SasPayError", async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ success: false, code: 401, error: { message: "Invalid API key", code: "authentication_failed" } }), { status: 401 })) as unknown as typeof fetch;
    const p = createCheckoutSession(config, input, fake);
    await expect(p).rejects.toBeInstanceOf(SasPayError);
    await expect(createCheckoutSession(config, input, fake)).rejects.toMatchObject({ status: 401, code: "authentication_failed" });
  });
  it("real 401 format { error: { detail } } is understood", async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ success: false, error: { detail: "Clé API invalide." }, code: 401 }), { status: 401 })) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, fake)).rejects.toMatchObject({ status: 401, code: "authentication_failed", message: "Clé API invalide." });
  });
  it("network failure → status 0", async () => {
    const fake = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(createCheckoutSession(config, input, fake)).rejects.toMatchObject({ status: 0 });
  });
});
