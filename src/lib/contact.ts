/**
 * Official VANNY contact (B5 — launch audit). Safe for client and server code.
 *
 * - WhatsApp / téléphone : the console value (Réglages → numéro de support)
 *   wins; this default is used when it is empty, and on public pages.
 * - E-mail officiel : used on the legal pages, the pricing page, and as the
 *   receipt address for phone-only accounts in online payment.
 * Each can be overridden by an environment variable without a code change.
 */
export const OFFICIAL_WHATSAPP = "+243 978 508 099";
export const OFFICIAL_EMAIL = "vannymanagerpro@gmail.com";

export function defaultSupportPhone(): string {
  return (process.env.PLATFORM_SUPPORT_PHONE?.trim() || OFFICIAL_WHATSAPP).slice(0, 40);
}

export function contactEmail(): string {
  return process.env.LEGAL_CONTACT_EMAIL?.trim() || OFFICIAL_EMAIL;
}

/** wa.me link with an optional pre-filled message; null when the number is unusable. */
export function whatsappLink(phone: string, message?: string): string | null {
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  // Congolese local format 0XXXXXXXXX → +243XXXXXXXXX
  if (digits.length === 10 && digits.startsWith("0")) digits = `243${digits.slice(1)}`;
  if (digits.length < 8) return null;
  return `https://wa.me/${digits}${message ? `?text=${encodeURIComponent(message)}` : ""}`;
}
