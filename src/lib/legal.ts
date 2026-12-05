import { OFFICIAL_EMAIL, OFFICIAL_WHATSAPP } from "./contact";

/**
 * B2 (launch audit) — identity shown on the legal pages.
 * Set the real values in the hosting environment (Vercel → Settings →
 * Environment Variables); read at build time. Empty → the line is hidden.
 */
export const LEGAL = {
  /** Who provides the service (company or person, as registered). */
  entityName: process.env.LEGAL_ENTITY_NAME?.trim() || "VANNY MANAGER PRO",
  /** Registered address / RCCM / ID nat. — optional, shown if set. */
  entityDetails: process.env.LEGAL_ENTITY_DETAILS?.trim() || "",
  /** Contact for data requests and complaints. */
  contactEmail: process.env.LEGAL_CONTACT_EMAIL?.trim() || OFFICIAL_EMAIL,
  /** WhatsApp shown on the legal pages. */
  contactWhatsApp: process.env.PLATFORM_SUPPORT_PHONE?.trim() || OFFICIAL_WHATSAPP,
  /** Version of the texts — bump when the content changes. */
  version: "2026-12-05",
  updatedLabel: "5 décembre 2026",
} as const;
