/**
 * 0022 — EXACT unit arithmetic for the multi-activity catalogue.
 *
 * Stock is always kept in an integer BASE unit (piece, bouteille, g, ml).
 * A sale unit holds `unitFactor` base units (kg = 1000 g); a packaging holds
 * `factor` base units (casier = 20 bouteilles, sac 50 kg = 50 000 g).
 *
 * Quantities typed by a user carry at most 3 decimals and are handled as
 * integer THOUSANDTHS ("milli") — never as floats — so every conversion is an
 * integer multiplication and is exact. A quantity is accepted only when it
 * maps to a whole number of base units: 1.235 kg → 1235 g ✓, 1.5 bouteille ✗.
 */

export const MAX_QTY_DECIMALS = 3;

/** Common units offered in the forms (free text stays allowed, max 20 chars). */
export const COMMON_UNITS = [
  "pièce",
  "kg",
  "g",
  "L",
  "ml",
  "bouteille",
  "canette",
  "verre",
  "portion",
  "boîte",
  "plaquette",
  "flacon",
  "tube",
  "sachet",
  "paquet",
  "sac",
  "carton",
  "casier",
  "pack",
  "paire",
  "m",
] as const;

/**
 * Parse a user quantity (number or string, "," or "." decimal separator) into
 * integer thousandths. Returns null when it is not a positive number with at
 * most 3 decimals.
 */
export function toMilli(input: number | string): number | null {
  const raw = typeof input === "number" ? String(input) : input.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,3})?$/.test(raw)) {
    // Numbers like 1e-7 or 0.1+0.2 artefacts are rejected, not rounded.
    return null;
  }
  const [intPart, fracPart = ""] = raw.split(".");
  const milli = Number(intPart) * 1000 + Number(fracPart.padEnd(3, "0"));
  if (!Number.isSafeInteger(milli) || milli <= 0) return null;
  return milli;
}

/**
 * Base units for `qtyMilli` thousandths of a unit worth `factor` base units.
 * Returns null when the result is not a whole number of base units.
 */
export function milliToBase(qtyMilli: number, factor: number): number | null {
  if (!Number.isSafeInteger(qtyMilli) || !Number.isSafeInteger(factor) || factor < 1) return null;
  const scaled = qtyMilli * factor;
  if (!Number.isSafeInteger(scaled) || scaled % 1000 !== 0) return null;
  const base = scaled / 1000;
  return base > 0 ? base : null;
}

/** True when the milli quantity is a whole number (1000, 2000, …). */
export function isWholeMilli(qtyMilli: number): boolean {
  return qtyMilli % 1000 === 0;
}

/**
 * Line total in minor units: unit price × quantity. Integer quantities keep
 * the legacy exact product; decimal quantities round half-up to the minor
 * unit (1.5 kg × 2 000 CDF = 3 000 CDF; 0.333 kg × 1 000 = 333).
 */
export function lineTotalMinor(qtyMilli: number, unitPriceMinor: number): number {
  if (isWholeMilli(qtyMilli)) return (qtyMilli / 1000) * unitPriceMinor;
  return Math.round((qtyMilli * unitPriceMinor) / 1000);
}

/** Quantity in sale units for display (base ÷ factor), as a JS number. */
export function baseToSaleUnits(qtyBase: number, unitFactor: number): number {
  if (unitFactor <= 1) return qtyBase;
  return Math.round((qtyBase / unitFactor) * 1000) / 1000;
}

/** "48,5 kg", "197 bouteilles" style label (French decimal comma). */
export function formatQty(qtyBase: number, unitFactor: number, unit: string): string {
  const v = baseToSaleUnits(qtyBase, unitFactor);
  const txt = v.toLocaleString("fr-FR", { maximumFractionDigits: 3 });
  return `${txt} ${unit}`.trim();
}

/**
 * Human breakdown of a base quantity into a packaging + remainder:
 * 197 bouteilles with casier=20 → "9 casier(s) + 17 bouteille(s)".
 */
export function packagingBreakdown(
  qtyBase: number,
  packaging: { label: string; factor: number },
  baseUnit: string,
): string {
  if (packaging.factor <= 1 || qtyBase < packaging.factor) return `${qtyBase} ${baseUnit}`;
  const whole = Math.floor(qtyBase / packaging.factor);
  const rest = qtyBase % packaging.factor;
  return rest > 0
    ? `${whole} ${packaging.label} + ${rest} ${baseUnit}`
    : `${whole} ${packaging.label}`;
}

/** Days until a lot expires (negative = expired). `today` as YYYY-MM-DD. */
export function daysUntil(expiresOn: string, today: string): number {
  const a = Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10));
  const b = Date.UTC(+expiresOn.slice(0, 4), +expiresOn.slice(5, 7) - 1, +expiresOn.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}
