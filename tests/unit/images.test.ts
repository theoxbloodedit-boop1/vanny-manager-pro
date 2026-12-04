import { describe, expect, it } from "vitest";
import {
  decodeStoredImage,
  detectImageMime,
  IMAGE_RESPONSE_SECURITY_HEADERS,
  MAX_IMAGE_BYTES,
  validateImageDataUrl,
} from "@/server/images";

/**
 * Audit F2 — stored XSS via SVG. Raster-only uploads, declared MIME must match
 * the detected bytes, served type always detected, hardening headers present.
 */

// Smallest valid PNG / JPEG / WebP headers (magic bytes + padding).
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const EVIL_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>fetch('/api/members')</script></svg>`,
);

const dataUrl = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;

describe("detectImageMime", () => {
  it("detects raster formats from magic bytes", () => {
    expect(detectImageMime(PNG)).toBe("image/png");
    expect(detectImageMime(JPEG)).toBe("image/jpeg");
    expect(detectImageMime(WEBP)).toBe("image/webp");
  });

  it("recognises SVG variants (BOM, XML prolog, comment, doctype)", () => {
    expect(detectImageMime(EVIL_SVG)).toBe("image/svg+xml");
    expect(detectImageMime(Buffer.from(`\uFEFF<?xml version="1.0"?>\n<!-- x --><!DOCTYPE svg><svg/>`))).toBe("image/svg+xml");
  });

  it("returns null for anything else", () => {
    expect(detectImageMime(Buffer.from("<html><script>1</script></html>"))).toBeNull();
    expect(detectImageMime(Buffer.from([0x89, 0x50]))).toBeNull();
  });
});

describe("validateImageDataUrl — new uploads", () => {
  it("accepts PNG / JPEG / WebP and keeps the detected type", () => {
    expect(validateImageDataUrl(dataUrl("image/png", PNG))).toBe(dataUrl("image/png", PNG));
    expect(validateImageDataUrl(dataUrl("image/jpeg", JPEG))).toBe(dataUrl("image/jpeg", JPEG));
    expect(validateImageDataUrl(dataUrl("image/webp", WEBP))).toBe(dataUrl("image/webp", WEBP));
  });

  it("normalizes harmless JPEG aliases", () => {
    expect(validateImageDataUrl(dataUrl("image/jpg", JPEG))).toBe(dataUrl("image/jpeg", JPEG));
  });

  it("returns null for empty input (unchanged contract)", () => {
    expect(validateImageDataUrl(null)).toBeNull();
    expect(validateImageDataUrl(undefined)).toBeNull();
    expect(validateImageDataUrl("   ")).toBeNull();
  });

  it("rejects SVG declared as SVG", () => {
    expect(() => validateImageDataUrl(dataUrl("image/svg+xml", EVIL_SVG))).toThrowError(/SVG/);
  });

  it("rejects SVG bytes smuggled under a raster label", () => {
    expect(() => validateImageDataUrl(dataUrl("image/png", EVIL_SVG))).toThrowError(/SVG/);
  });

  it("rejects a declared type that does not match the bytes", () => {
    expect(() => validateImageDataUrl(dataUrl("image/png", JPEG))).toThrowError(/ne correspond pas/);
  });

  it("rejects non-image and unsupported MIME types", () => {
    expect(() => validateImageDataUrl(dataUrl("text/html", PNG))).toThrow();
    expect(() => validateImageDataUrl(dataUrl("image/gif", PNG))).toThrow();
    expect(() => validateImageDataUrl("https://evil.example/x.png")).toThrow();
  });

  it("rejects malformed base64, empty and oversized payloads", () => {
    expect(() => validateImageDataUrl("data:image/png;base64,@@@")).toThrowError(/mal formatée/);
    expect(() => validateImageDataUrl("data:image/png;base64,")).toThrowError(/vide/);
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]);
    expect(() => validateImageDataUrl(dataUrl("image/png", big))).toThrowError(/trop lourde/);
  });

  it("uses the caller's error codes (logo)", () => {
    try {
      validateImageDataUrl(dataUrl("image/svg+xml", EVIL_SVG), { invalidCode: "INVALID_LOGO" });
      expect.unreachable();
    } catch (e) {
      expect(e).toMatchObject({ status: 400, code: "INVALID_LOGO" });
    }
  });
});

describe("decodeStoredImage — serving", () => {
  it("serves the DETECTED type, not the stored label", () => {
    const img = decodeStoredImage(dataUrl("image/png", JPEG));
    expect(img?.mime).toBe("image/jpeg");
    expect(img?.filename).toBe("image.jpg");
  });

  it("keeps legacy SVG displayable (identified as SVG, served under sandbox headers)", () => {
    // A label like text/html stored by an old client cannot change the type.
    const img = decodeStoredImage(dataUrl("text/html", EVIL_SVG));
    expect(img?.mime).toBe("image/svg+xml");
  });

  it("refuses to echo unrecognised content", () => {
    expect(decodeStoredImage(dataUrl("image/png", Buffer.from("<html>")))).toBeNull();
    expect(decodeStoredImage("not a data url")).toBeNull();
  });

  it("hardening headers forbid script and isolate the origin", () => {
    expect(IMAGE_RESPONSE_SECURITY_HEADERS["Content-Security-Policy"]).toBe("default-src 'none'; sandbox");
    expect(IMAGE_RESPONSE_SECURITY_HEADERS["X-Content-Type-Options"]).toBe("nosniff");
  });
});
