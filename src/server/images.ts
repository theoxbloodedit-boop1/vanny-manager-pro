/**
 * ADR-0022 — shared image validation + safe serving.
 *
 * Every user-supplied image (product photo, tenant logo) goes through the same
 * fail-closed validation: data URL, image MIME, size cap, magic-byte sniff.
 *
 * SECURITY (audit F2 — stored XSS via SVG):
 *   - SVG is an XML document that can embed <script>, event handlers and
 *     foreign content. Served from the app origin it executes with the
 *     viewer's session. New uploads are therefore RASTER ONLY (PNG, JPEG, WebP).
 *   - The MIME type declared by the client must MATCH the type detected from
 *     the bytes. The stored/served type is always the DETECTED one — the
 *     client's label is never trusted.
 *   - Images already stored before this change (possibly SVG) keep rendering
 *     inside <img> (where scripts never run), and are served with
 *     IMAGE_RESPONSE_SECURITY_HEADERS (CSP `default-src 'none'; sandbox`) so a
 *     direct navigation to the URL cannot execute anything either.
 */
import { ApiError } from "./errors";

/** Max image size: 1.5 MB (decoded bytes). */
export const MAX_IMAGE_BYTES = 1_500_000;

/** The only formats accepted for NEW uploads. */
export const ALLOWED_UPLOAD_MIME = ["image/png", "image/jpeg", "image/webp"] as const;
export type RasterMime = (typeof ALLOWED_UPLOAD_MIME)[number];

/** Every type this module can recognise (SVG only for legacy serving). */
export type DetectedMime = RasterMime | "image/svg+xml";

/** Harmless spellings browsers/OSes use for JPEG. */
const MIME_ALIASES: Record<string, RasterMime> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
};

const FILE_EXTENSION: Record<DetectedMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

const DATA_URL_RE = /^data:([^;,]+);base64,(.*)$/s;

/**
 * Detect the real format from the leading bytes (magic numbers).
 * Returns null for anything that is not a recognised image.
 */
export function detectImageMime(bytes: Uint8Array): DetectedMime | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12 &&
    Buffer.from(bytes.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(bytes.subarray(8, 12)).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  // SVG / XML: recognised so legacy rows can be served SAFELY — never accepted
  // for a new upload. Tolerates a BOM, an XML prolog, comments and a doctype.
  const head = Buffer.from(bytes.subarray(0, 1024)).toString("utf8").replace(/^\uFEFF/, "");
  if (/^\s*(<\?xml[\s\S]*?\?>\s*)?(<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s/>]/i.test(head)) {
    return "image/svg+xml";
  }
  return null;
}

export interface ImageValidationOptions {
  /** Error code returned to the client (product: INVALID_IMAGE, logo: INVALID_LOGO). */
  invalidCode?: string;
  /** Error code for the size cap (product: IMAGE_TOO_LARGE, logo: LOGO_TOO_LARGE). */
  tooLargeCode?: string;
  /** Noun used in the French messages ("L'image", "Le logo"). */
  label?: string;
  /** Size-cap message prefix ("Image trop lourde", "Logo trop lourd"). */
  tooLargeText?: string;
}

/**
 * Validate an image data URL for a NEW upload. Returns the normalized data URL
 * (detected MIME + canonical base64), or null for null/empty input.
 * Throws ApiError(400) on any invalid input (fail-closed).
 */
export function validateImageDataUrl(
  imageUrl: string | null | undefined,
  options: ImageValidationOptions = {},
): string | null {
  const invalid = options.invalidCode ?? "INVALID_IMAGE";
  const tooLarge = options.tooLargeCode ?? "IMAGE_TOO_LARGE";
  const label = options.label ?? "L'image";

  if (imageUrl === null || imageUrl === undefined) return null;
  const trimmed = imageUrl.trim();
  if (!trimmed) return null;

  const match = DATA_URL_RE.exec(trimmed);
  if (!match) {
    throw new ApiError(400, invalid, `${label} doit être un fichier image (data URL).`);
  }
  const rawMime = match[1]!.trim().toLowerCase();
  const declared = MIME_ALIASES[rawMime] ?? rawMime;
  const b64 = match[2]!.replace(/\s+/g, "");

  if (declared === "image/svg+xml") {
    throw new ApiError(
      400,
      invalid,
      "Le format SVG n'est plus accepté pour des raisons de sécurité. Utilisez une image PNG, JPG ou WebP.",
    );
  }
  if (!(ALLOWED_UPLOAD_MIME as readonly string[]).includes(declared)) {
    throw new ApiError(400, invalid, `${label} doit être une image PNG, JPG ou WebP.`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new ApiError(400, invalid, "Image mal formatée.");
  }

  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) {
    throw new ApiError(400, invalid, "Image vide.");
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ApiError(
      400,
      tooLarge,
      `${options.tooLargeText ?? "Image trop lourde"} (max ${Math.round(MAX_IMAGE_BYTES / 1000)} KB).`,
    );
  }

  const detected = detectImageMime(bytes);
  if (detected === "image/svg+xml") {
    throw new ApiError(
      400,
      invalid,
      "Le format SVG n'est plus accepté pour des raisons de sécurité. Utilisez une image PNG, JPG ou WebP.",
    );
  }
  if (detected === null) {
    throw new ApiError(400, invalid, "Format d'image non supporté (png, jpg, webp).");
  }
  if (detected !== declared) {
    throw new ApiError(
      400,
      invalid,
      `Le type déclaré (${rawMime}) ne correspond pas au contenu réel du fichier (${detected}).`,
    );
  }
  // Re-encode: the stored value is exactly what was verified.
  return `data:${detected};base64,${bytes.toString("base64")}`;
}

export interface StoredImage {
  /** MIME detected from the bytes — never the label stored in the data URL. */
  mime: DetectedMime;
  bytes: Buffer;
  /** Suggested file name for Content-Disposition (e.g. "image.png"). */
  filename: string;
}

/**
 * Decode an image previously stored as a data URL, for serving. The response
 * type is derived from the BYTES; an unrecognisable payload returns null (the
 * caller answers with an error instead of echoing arbitrary content).
 */
export function decodeStoredImage(dataUrl: string): StoredImage | null {
  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) return null;
  const bytes = Buffer.from(match[2]!.replace(/\s+/g, ""), "base64");
  if (bytes.length === 0) return null;
  const mime = detectImageMime(bytes);
  if (!mime) return null;
  return { mime, bytes, filename: `image.${FILE_EXTENSION[mime]}` };
}

/**
 * Hardening headers for every image response. Even if a legacy SVG is opened
 * directly in the browser, `default-src 'none'` + `sandbox` give it an opaque
 * origin with no script, no network and no access to the app's cookies/APIs.
 * Has no effect on normal <img> rendering.
 */
export const IMAGE_RESPONSE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
};
