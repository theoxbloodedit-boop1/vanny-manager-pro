import { describe, expect, it } from "vitest";
import {
  attachmentLabel,
  contentDisposition,
  detectAudioMime,
  safeFileName,
  validateAttachment,
} from "../../src/server/chat-attachments";

const dataUrl = (bytes: Buffer | string, mime = "application/octet-stream") =>
  `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 73, 72, 68, 82]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 1)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 2)]);
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from("ftypM4A "), Buffer.alloc(24, 3)]);
const OGG = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(32, 4)]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n");
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(32, 5)]);

describe("0025 — chat attachments: type detected from the bytes", () => {
  it("photos: PNG/JPEG accepted as image, whatever the declared label", () => {
    expect(validateAttachment({ name: "IMG_001.HEIC", dataUrl: dataUrl(JPEG, "image/heic") })).toMatchObject({ kind: "image", mime: "image/jpeg", fileName: "IMG_001.jpg" });
    expect(validateAttachment({ dataUrl: dataUrl(PNG, "text/plain") })).toMatchObject({ kind: "image", mime: "image/png", fileName: "photo.png" });
  });

  it("voice notes: WebM (Android/Chrome), MP4 (iPhone), Ogg — with duration", () => {
    expect(validateAttachment({ name: "message-vocal.webm", dataUrl: dataUrl(WEBM, "audio/webm;codecs=opus"), durationSec: 12.4 })).toMatchObject({ kind: "audio", mime: "audio/webm", durationSec: 12 });
    expect(validateAttachment({ name: "x.m4a", dataUrl: dataUrl(M4A, "audio/mp4") })).toMatchObject({ kind: "audio", mime: "audio/mp4", durationSec: null });
    expect(detectAudioMime(OGG)).toBe("audio/ogg");
  });

  it("documents: PDF, Word/Excel (by extension on a real ZIP), text/CSV", () => {
    expect(validateAttachment({ name: "facture.pdf", dataUrl: dataUrl(PDF) })).toMatchObject({ kind: "file", mime: "application/pdf", fileName: "facture.pdf" });
    expect(validateAttachment({ name: "stock.xlsx", dataUrl: dataUrl(ZIP) }).mime).toContain("spreadsheetml");
    expect(validateAttachment({ name: "liste.csv", dataUrl: dataUrl("nom;qte\nSavon;3\n") })).toMatchObject({ mime: "text/csv" });
  });

  it("REFUSES anything that could run in a browser or on a phone", () => {
    const refused = [
      { name: "page.html", dataUrl: dataUrl("<!doctype html><script>alert(1)</script>", "text/html") },
      { name: "logo.svg", dataUrl: dataUrl('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml") },
      { name: "piege.txt", dataUrl: dataUrl("<html><body onload=alert(1)>") },
      { name: "app.apk", dataUrl: dataUrl(ZIP) }, // ZIP but not an office extension
      { name: "virus.exe", dataUrl: dataUrl(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(40)])) },
      { name: "script.js", dataUrl: dataUrl("alert(document.cookie)") },
    ];
    for (const r of refused) {
      expect(() => validateAttachment(r), r.name).toThrow(expect.objectContaining({ status: 400, code: "INVALID_ATTACHMENT" }));
    }
  });

  it("size caps: 3 MB per file, 2 MB per photo; empty refused", () => {
    expect(() => validateAttachment({ name: "gros.pdf", dataUrl: dataUrl(Buffer.concat([PDF, Buffer.alloc(3_000_001)])) })).toThrow(
      expect.objectContaining({ status: 413, code: "ATTACHMENT_TOO_LARGE" }),
    );
    expect(() => validateAttachment({ dataUrl: dataUrl(Buffer.concat([JPEG, Buffer.alloc(2_000_001)])) })).toThrow(expect.objectContaining({ status: 413 }));
    expect(() => validateAttachment({ dataUrl: "data:image/png;base64," })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => validateAttachment({ dataUrl: "pas une data url" })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it("file names are harmless; downloads use attachment, media inline", () => {
    expect(safeFileName('../../etc/"pass<wd>".pdf', "pdf")).toBe("passwd.pdf");
    expect(safeFileName("", "pdf")).toBe("fichier.pdf");
    expect(contentDisposition("file", "Facture été.pdf")).toMatch(/^attachment; filename="Facture _t_.pdf"; filename\*=UTF-8''Facture%20%C3%A9t%C3%A9\.pdf$/);
    expect(contentDisposition("image", "photo.jpg")).toMatch(/^inline;/);
    expect(attachmentLabel({ kind: "audio", fileName: "x.webm", durationSec: 75 })).toBe("🎤 Message vocal (1:15)");
    expect(attachmentLabel({ kind: "file", fileName: "facture.pdf", durationSec: null })).toBe("📎 facture.pdf");
  });
});
