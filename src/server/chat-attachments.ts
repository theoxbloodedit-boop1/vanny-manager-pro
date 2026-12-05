/**
 * 0025 — CHAT ATTACHMENTS: photo, voice note, file.
 *
 * Fail-closed validation, same philosophy as ADR-0022 (images):
 *   - the TYPE is detected from the bytes (magic numbers); the client's label
 *     and the file extension are never trusted for what is served;
 *   - only an allow-list is accepted: raster images (PNG/JPEG/WebP), audio
 *     (WebM/Ogg/MP4-M4A/MP3/AAC/WAV), PDF, Word/Excel/PowerPoint, plain text/CSV;
 *   - anything that could run in a browser (HTML, SVG, JS, executables…) is
 *     refused;
 *   - files are served with `Content-Disposition: attachment`, images and audio
 *     inline, always with `Content-Security-Policy: default-src 'none'; sandbox`
 *     and `nosniff` (see ATTACHMENT_RESPONSE_SECURITY_HEADERS).
 *
 * Size: 3 MB per attachment (JSON/base64 keeps the request under the 4.5 MB
 * serverless body limit). The client compresses photos before sending.
 */
import { ApiError } from "./errors";
import { detectImageMime } from "./images";

export const MAX_ATTACHMENT_BYTES = 3_000_000;
export const MAX_IMAGE_ATTACHMENT_BYTES = 2_000_000;
export const MAX_VOICE_SECONDS = 300;

export type AttachmentKind = "image" | "audio" | "file";

export interface ValidatedAttachment {
  kind: AttachmentKind;
  mime: string;
  fileName: string;
  bytes: Buffer;
  durationSec: number | null;
}

const DATA_URL_RE = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s;

const OFFICE_ZIP: Record<string, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const OFFICE_LEGACY: Record<string, string> = {
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
};
const TEXT_TYPES: Record<string, string> = {
  txt: "text/plain",
  csv: "text/csv",
};
const AUDIO_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/mpeg": "mp3",
  "audio/aac": "aac",
  "audio/wav": "wav",
};
const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

const ascii = (b: Buffer, start: number, end: number) => b.subarray(start, end).toString("latin1");

/** Audio container detected from the leading bytes, or null. */
export function detectAudioMime(b: Buffer): string | null {
  if (b.length < 12) return null;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "audio/webm";
  if (ascii(b, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(b, 4, 8) === "ftyp") return "audio/mp4";
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(b, 0, 3) === "ID3") return "audio/mpeg";
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xf6) === 0xf0) return "audio/aac"; // ADTS
  if (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0) return "audio/mpeg"; // MPEG frame sync
  return null;
}

function isUtf8Text(b: Buffer): boolean {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

/** Looks like markup a browser could execute, even inside a "text" file. */
function looksLikeMarkup(b: Buffer): boolean {
  const head = b.subarray(0, 512).toString("utf8").replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return /^(<!doctype|<html|<script|<svg|<\?xml|<body|<iframe)/.test(head);
}

/** Keep a readable, harmless file name (no path, no control/quote characters). */
export function safeFileName(raw: string | undefined, ext: string): string {
  const base = (raw ?? "")
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f"<>:*?|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const withoutExt = base.replace(/\.[A-Za-z0-9]{1,8}$/, "").slice(0, 100) || "fichier";
  return `${withoutExt}.${ext}`;
}

const extOf = (name: string | undefined) => (/\.([A-Za-z0-9]{1,8})$/.exec(name ?? "")?.[1] ?? "").toLowerCase();

const REFUSED =
  "Type de fichier non accepté. Envoyez une photo, un message vocal, un PDF, un document Word / Excel / PowerPoint ou un fichier texte.";

/**
 * Validate an attachment sent as a base64 data URL. The KIND is derived from
 * the bytes (a photo picked through « Fichier » is still shown as a photo).
 */
export function validateAttachment(input: { name?: string | undefined; dataUrl: string; durationSec?: number | undefined }): ValidatedAttachment {
  const m = DATA_URL_RE.exec(input.dataUrl.trim());
  if (!m) throw new ApiError(400, "INVALID_ATTACHMENT", "Pièce jointe illisible. Réessayez.");
  const b64 = m[2]!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) throw new ApiError(400, "INVALID_ATTACHMENT", "Pièce jointe mal formatée.");
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) throw new ApiError(400, "INVALID_ATTACHMENT", "Le fichier est vide.");
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new ApiError(413, "ATTACHMENT_TOO_LARGE", `Fichier trop lourd (maximum ${MAX_ATTACHMENT_BYTES / 1_000_000} Mo).`);
  }
  const ext = extOf(input.name);

  // 1. Images (raster only — SVG is refused: it can carry scripts).
  const image = detectImageMime(bytes);
  if (image === "image/svg+xml") throw new ApiError(400, "INVALID_ATTACHMENT", REFUSED);
  if (image) {
    if (bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw new ApiError(413, "ATTACHMENT_TOO_LARGE", `Photo trop lourde (maximum ${MAX_IMAGE_ATTACHMENT_BYTES / 1_000_000} Mo).`);
    }
    return { kind: "image", mime: image, fileName: safeFileName(input.name || "photo", IMAGE_EXT[image]!), bytes, durationSec: null };
  }

  // 2. PDF and office documents (before audio: their headers never collide).
  if (ascii(bytes, 0, 5) === "%PDF-") {
    return { kind: "file", mime: "application/pdf", fileName: safeFileName(input.name, "pdf"), bytes, durationSec: null };
  }
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const mime = OFFICE_ZIP[ext];
    if (!mime) throw new ApiError(400, "INVALID_ATTACHMENT", REFUSED);
    return { kind: "file", mime, fileName: safeFileName(input.name, ext), bytes, durationSec: null };
  }
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    const mime = OFFICE_LEGACY[ext];
    if (!mime) throw new ApiError(400, "INVALID_ATTACHMENT", REFUSED);
    return { kind: "file", mime, fileName: safeFileName(input.name, ext), bytes, durationSec: null };
  }

  // 3. Audio (voice notes recorded in the browser, or audio files).
  const audio = detectAudioMime(bytes);
  if (audio) {
    const d = input.durationSec;
    const durationSec = typeof d === "number" && Number.isFinite(d) ? Math.max(0, Math.min(600, Math.round(d))) : null;
    return { kind: "audio", mime: audio, fileName: safeFileName(input.name || "message-vocal", AUDIO_EXT[audio]!), bytes, durationSec };
  }

  // 4. Plain text / CSV (never markup).
  if (TEXT_TYPES[ext] && isUtf8Text(bytes) && !looksLikeMarkup(bytes)) {
    return { kind: "file", mime: TEXT_TYPES[ext]!, fileName: safeFileName(input.name, ext), bytes, durationSec: null };
  }

  throw new ApiError(400, "INVALID_ATTACHMENT", REFUSED);
}

/** Text stored in the message row when there is no caption (previews, push). */
export function attachmentLabel(a: { kind: string; fileName: string; durationSec: number | null }): string {
  if (a.kind === "image") return "📷 Photo";
  if (a.kind === "audio") {
    if (a.durationSec === null) return "🎤 Message vocal";
    const mm = Math.floor(a.durationSec / 60);
    const ss = String(a.durationSec % 60).padStart(2, "0");
    return `🎤 Message vocal (${mm}:${ss})`;
  }
  return `📎 ${a.fileName}`;
}

/** Hardening for every attachment response (no script, no sniffing). */
export const ATTACHMENT_RESPONSE_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "default-src 'none'; media-src 'self'; sandbox",
  "X-Content-Type-Options": "nosniff",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
};

/** Content-Disposition: inline for photos/audio, download for documents. */
export function contentDisposition(kind: string, fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "");
  const mode = kind === "file" ? "attachment" : "inline";
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
