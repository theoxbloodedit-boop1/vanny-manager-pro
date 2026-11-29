/**
 * Money helpers — the ONLY place allowed to do arithmetic on amounts.
 *
 * Rules (ADR-0005):
 *  - all amounts are integer minor units held in `bigint` columns
 *  - every amount carries an explicit currency
 *  - no floats, no `Math.round` on money anywhere else
 */

export const CURRENCY_EXPONENTS = {
  /** US dollar — 100 cents. */
  USD: 2,
  /** Congolese franc — no sub-unit in practice. */
  CDF: 0,
} as const;

export const CURRENCIES = ["USD", "CDF"] as const;

export type Currency = keyof typeof CURRENCY_EXPONENTS;

export function isCurrency(value: string): value is Currency {
  return (CURRENCIES as readonly string[]).includes(value);
}

export function assertCurrency(value: string): Currency {
  if (!isCurrency(value)) {
    throw new Error(`Unsupported currency: "${value}". Expected one of ${CURRENCIES.join(", ")}.`);
  }
  return value;
}

/** Minor units per major unit for a currency. */
export function minorUnit(currency: Currency): number {
  return 10 ** CURRENCY_EXPONENTS[currency];
}

/** 5.5 USD → 550. Throws on non-representable input. */
export function toMinor(amount: number, currency: Currency): number {
  const factor = minorUnit(currency);
  const minor = amount * factor;
  if (!Number.isSafeInteger(minor)) {
    throw new Error(
      `Amount ${amount} ${currency} is not representable in minor units (got ${minor}).`,
    );
  }
  return minor;
}

/** 550 → 5.5. Only for display; never for arithmetic. */
export function fromMinor(minor: number, currency: Currency): number {
  return minor / minorUnit(currency);
}

/**
 * Round minor units to the nearest multiple of `stepMinor`.
 * Used for CDF change, where merchants round to 50 or 100 francs.
 * Ties round half away from zero, which is what a cashier does with coins.
 */
export function roundToStep(minor: number, stepMinor: number): number {
  if (!Number.isSafeInteger(minor)) {
    throw new Error(`roundToStep received a non-integer amount: ${minor}`);
  }
  if (!Number.isSafeInteger(stepMinor) || stepMinor <= 0) {
    throw new Error(`roundToStep received an invalid step: ${stepMinor}`);
  }
  if (stepMinor === 1) return minor;
  const sign = minor < 0 ? -1 : 1;
  const abs = Math.abs(minor);
  return sign * Math.round(abs / stepMinor) * stepMinor;
}

/** Locale-aware display. French (DRC) by default. */
export function formatMinor(
  minor: number,
  currency: Currency,
  locale = "fr-CD",
): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency,
    // Both bounds must equal the exponent: USD 5.50 must render "5,50",
    // not "5,5". CDF's exponent is 0, so francs render without decimals.
    minimumFractionDigits: CURRENCY_EXPONENTS[currency],
    maximumFractionDigits: CURRENCY_EXPONENTS[currency],
  }).format(fromMinor(minor, currency));
}

/**
 * MARGE / BÉNÉFICE — the single source of truth for per-unit profit math.
 *
 * CRM rule (ADR pricing): margin is DERIVED, never stored. Given the cost
 * basis (prix d'achat) and the selling price (prix de vente) in minor units:
 *   - profitMinor = priceMinor - costMinor  (bénéfice unitaire)
 *   - marginPct  = profit / price * 100     (taux de marge, % du prix de vente)
 *
 * Margin rate is expressed on the SELLING price (classic retail convention).
 * Returns marginPct = null when a price or cost is missing, or when the
 * price is not positive — never a fabricated number. All arithmetic stays in
 * integer minor units (ADR-0005): no floats, no rounding of stored amounts.
 */
export interface Margin {
  /** Bénéfice unitaire en minor units (prix - coût). 0 si coût inconnu. */
  profitMinor: number;
  /** Taux de marge en % du prix de vente, 1 décimale. null si non calculable. */
  marginPct: number | null;
}

export function computeMargin(
  costMinor: number | null | undefined,
  priceMinor: number | null | undefined,
): Margin {
  if (priceMinor == null || priceMinor <= 0) {
    return { profitMinor: 0, marginPct: null };
  }
  if (costMinor == null) {
    // Price known, cost unknown: we cannot claim a profit figure, only that
    // the price is positive. marginPct stays null (no fabricated margin).
    return { profitMinor: 0, marginPct: null };
  }
  const profitMinor = priceMinor - costMinor;
  // Integer math: margin% = profit / price * 100, rounded to 1 decimal.
  const marginPct = Math.round((profitMinor * 1000) / priceMinor) / 10;
  return { profitMinor, marginPct };
}
