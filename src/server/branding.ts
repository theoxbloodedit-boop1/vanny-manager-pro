/**
 * ADR-0020 — TENANT BRANDING service layer.
 *
 * Lets an owner personalise their space beyond the static theme catalog:
 *   - brandName  : display name shown in the tenant header / login
 *                  (NULL → falls back to the org name).
 *   - logoUrl    : data URL (base64) of the tenant logo (NULL → VANNY mark).
 *   - brandColor : hex accent override (#RRGGBB) (NULL → theme accent).
 *
 * All three are validated app-side and fail-closed:
 *   - brandColor must be a valid #RRGGBB (or null).
 *   - logoUrl must be a data: URL of a RASTER image (PNG/JPEG/WebP — no SVG,
 *     audit F2), under a size cap, whose declared MIME matches the type
 *     detected from the bytes (shared pipeline in ./images). Rejected with
 *     400 otherwise.
 *
 * Authorization: `org.settings.manage` via `authorize()` (owner). The UPDATE
 * runs inside `withTenantDb`, so RLS scopes it to the caller's own org — a
 * cross-tenant write is impossible by construction.
 */
import { eq } from "drizzle-orm";
import * as z from "zod";
import { withTenantDb } from "../db/tenant";
import { organizations } from "../db/schema/org";
import { ApiError } from "./errors";
import { requireActiveOrg } from "./members";
import { authorize } from "./rbac/authorize";
import { validateImageDataUrl } from "./images";

/** Hex color: #RGB or #RRGGBB. */
const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const brandingBody = z.object({
  brandName: z.string().min(1).max(120).optional(),
  logoUrl: z.string().max(4_000_000).nullable().optional(),
  brandColor: z.string().max(16).nullable().optional(),
});

export interface Branding {
  brandName: string | null;
  logoUrl: string | null;
  brandColor: string | null;
  themeId: string | null;
}

/** Read the org's branding (brand name / logo / accent + theme). */
export async function getOrgBranding(headers: Headers): Promise<Branding> {
  const { orgId } = await requireActiveOrg(headers);
  const rows = await withTenantDb(orgId, (db) =>
    db
      .select({
        brandName: organizations.brandName,
        logoUrl: organizations.logoUrl,
        brandColor: organizations.brandColor,
        themeId: organizations.themeId,
      })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1),
  );
  const row = rows[0];
  return {
    brandName: row?.brandName ?? null,
    logoUrl: row?.logoUrl ?? null,
    brandColor: row?.brandColor ?? null,
    themeId: row?.themeId ?? null,
  };
}

/** Logo validation: the shared raster-only, MIME-matched pipeline (audit F2). */
function validateLogo(logoUrl: string | null | undefined): string | null {
  return validateImageDataUrl(logoUrl, {
    invalidCode: "INVALID_LOGO",
    tooLargeCode: "LOGO_TOO_LARGE",
    label: "Le logo",
    tooLargeText: "Logo trop lourd",
  });
}

/**
 * Update the org's branding. All provided fields are validated then written
 * in a single tenant-scoped UPDATE. Unknown/absent fields are left untouched.
 */
export async function setOrgBranding(
  headers: Headers,
  raw: unknown,
): Promise<Branding> {
  const body = brandingBody.parse(raw);

  // Validate color (fail-closed).
  let color: string | null | undefined;
  if (body.brandColor !== undefined) {
    const raw = body.brandColor;
    const c = raw === null ? "" : raw.trim();
    if (c === "") color = null;
    else if (HEX_COLOR_RE.test(c)) color = c.toLowerCase();
    else {
      throw new ApiError(
        400,
        "INVALID_COLOR",
        "Couleur invalide (format #RRGGBB).",
      );
    }
  }

  const { userId, orgId } = await requireActiveOrg(headers);
  await withTenantDb(orgId, async (db) => {
    await authorize(db, { userId, permission: "org.settings.manage" });
    const patch: Record<string, unknown> = {};
    if (body.brandName !== undefined) patch.brandName = body.brandName.trim();
    if (body.logoUrl !== undefined) {
      // The branding panel re-sends the CURRENT logo on every save. A logo
      // stored before raster-only uploads (audit F2, possibly SVG) must not
      // block saving the name/colour: an unchanged value is left as is —
      // it was already accepted and is only ever rendered inside <img>.
      // Any NEW logo goes through the full validation (fail-closed).
      const [current] = await db
        .select({ logoUrl: organizations.logoUrl })
        .from(organizations)
        .where(eq(organizations.id, orgId))
        .limit(1);
      const unchanged =
        typeof body.logoUrl === "string" &&
        current?.logoUrl != null &&
        body.logoUrl === current.logoUrl;
      if (!unchanged) patch.logoUrl = validateLogo(body.logoUrl);
    }
    if (body.brandColor !== undefined) patch.brandColor = color;
    if (Object.keys(patch).length === 0) return;
    await db
      .update(organizations)
      .set(patch)
      .where(eq(organizations.id, orgId));
  });

  return getOrgBranding(headers);
}
