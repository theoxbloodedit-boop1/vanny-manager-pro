import { CURRENCY_EXPONENTS, type Currency } from "./money";

/** Parse a decimal amount without binary floating-point rounding. */
export function parseMajorAmount(value: string, currency: Currency): number | null {
  const raw = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const [whole = "0", fraction = ""] = raw.split(".");
  const exponent = CURRENCY_EXPONENTS[currency];
  if (fraction.slice(exponent).replace(/0/g, "").length > 0) return null;
  const factor = 10n ** BigInt(exponent);
  const fractionMinor = exponent === 0 ? 0n : BigInt((fraction.slice(0, exponent) + "0".repeat(exponent)).slice(0, exponent));
  const amount = BigInt(whole) * factor + fractionMinor;
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(amount);
}

/** Arithmetic for a single receivable, always in one currency's minor units. */
export function outstandingMinor(totalMinor: number, discountMinor: number, paidMinor: number): number {
  for (const value of [totalMinor, discountMinor, paidMinor]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Receivable values must be non-negative safe integers.");
  }
  if (discountMinor > totalMinor || paidMinor > totalMinor - discountMinor) {
    throw new RangeError("Discount or settlements exceed the receivable.");
  }
  return totalMinor - discountMinor - paidMinor;
}

export function validateSettlementAmount(amountMinor: number, dueMinor: number): boolean {
  return Number.isSafeInteger(amountMinor) && amountMinor > 0 && Number.isSafeInteger(dueMinor) && dueMinor >= 0 && amountMinor <= dueMinor;
}

// ---------------------------------------------------------------------------
// 0028 — RELANCES (follow-ups) helpers, shared by server and UI.
// ---------------------------------------------------------------------------

/**
 * Normalise a phone number for a wa.me link (digits only, international).
 * DRC numbers typed locally ("0978 50 80 99", "978508099") become 243…;
 * "+243…" / "00243…" keep their country code. Returns null when unusable.
 */
export function whatsappNumber(raw: string | null | undefined, defaultCountry = "243"): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  else if (raw.trim().startsWith("+")) { /* already international */ }
  else if (digits.startsWith("0") && digits.length === 10) digits = defaultCountry + digits.slice(1);
  else if (digits.length === 9 && !digits.startsWith("0")) digits = defaultCountry + digits;
  return digits.length >= 10 && digits.length <= 15 ? digits : null;
}

/** Whole days between two ISO dates (YYYY-MM-DD): positive = `to` is after `from`. */
export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.UTC(Number(fromIso.slice(0, 4)), Number(fromIso.slice(5, 7)) - 1, Number(fromIso.slice(8, 10)));
  const b = Date.UTC(Number(toIso.slice(0, 4)), Number(toIso.slice(5, 7)) - 1, Number(toIso.slice(8, 10)));
  return Math.round((b - a) / 86_400_000);
}

/** Add days to an ISO date (YYYY-MM-DD). */
export function addDaysIso(iso: string, days: number): string {
  const d = new Date(Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)) + days));
  return d.toISOString().slice(0, 10);
}

export type CreditStatus = "late" | "today" | "soon" | "ok" | "promised" | "broken";

/**
 * Where a credit stands, from the cashier's point of view:
 *  - promised : the customer promised a date that has not passed yet;
 *  - broken   : the promised date passed and the debt is still open;
 *  - late / today / soon (≤ 3 days) / ok : relative to the due date.
 */
export function creditStatus(dueOn: string, today: string, promisedOn?: string | null): { status: CreditStatus; days: number } {
  if (promisedOn) {
    const p = daysBetween(today, promisedOn);
    if (p >= 0) return { status: "promised", days: p };
    if (daysBetween(today, dueOn) < 0) return { status: "broken", days: -p };
  }
  const d = daysBetween(today, dueOn);
  if (d < 0) return { status: "late", days: -d };
  if (d === 0) return { status: "today", days: 0 };
  if (d <= 3) return { status: "soon", days: d };
  return { status: "ok", days: d };
}

function frDate(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

/** Polite French reminder, ready to send on WhatsApp. */
export function reminderMessage(input: {
  customerName: string;
  shopName: string;
  amount: string;
  saleDate: string;
  dueOn: string;
  today: string;
}): string {
  const first = input.customerName.trim().split(/\s+/)[0] || input.customerName.trim();
  const late = daysBetween(input.today, input.dueOn) < 0;
  const when = late
    ? `Le paiement était prévu le ${frDate(input.dueOn)}.`
    : `Le paiement est prévu pour le ${frDate(input.dueOn)}.`;
  return [
    `Bonjour ${first},`,
    `ici ${input.shopName}. Petit rappel amical : il reste ${input.amount} à régler pour votre achat à crédit du ${frDate(input.saleDate)}.`,
    when,
    "Vous pouvez payer en boutique ou par Mobile Money (M-Pesa, Airtel Money, Orange Money).",
    "Merci beaucoup pour votre confiance !",
  ].join("\n");
}

/** wa.me link with a prefilled message (or null when the phone is unusable). */
export function whatsappLink(phone: string | null | undefined, message: string): string | null {
  const n = whatsappNumber(phone);
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(message)}` : null;
}
