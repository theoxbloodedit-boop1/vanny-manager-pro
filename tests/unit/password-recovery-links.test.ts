import { describe, expect, it } from "vitest";
import { buildResetPasswordLink, resolvePublicAppURL } from "../../src/auth/base-url";
import { supportWhatsAppUrl } from "../../src/lib/auth-client";
import { captureResetToken, resetLinkCapture } from "../../src/server/reset-link-capture";

describe("B1 — liens de réinitialisation", () => {
  it("prefers the stable production domain over the deployment URL", () => {
    expect(
      resolvePublicAppURL({ VERCEL_URL: "app-abc123.vercel.app", APP_PRODUCTION_URL: "https://vanny.app/" }),
    ).toBe("https://vanny.app");
    expect(resolvePublicAppURL({ VERCEL_URL: "app-abc123.vercel.app" })).toBe("https://app-abc123.vercel.app");
    expect(resolvePublicAppURL({ APP_PRODUCTION_URL: "pas-une-url" })).toBe("http://localhost:3000");
  });

  it("builds the page link with an encoded token", () => {
    expect(buildResetPasswordLink("a+b/c", { APP_PRODUCTION_URL: "https://vanny.app" })).toBe(
      "https://vanny.app/auth/nouveau-mot-de-passe?token=a%2Bb%2Fc",
    );
  });

  it("captures a token only inside the operator scope and only for that account", () => {
    expect(captureResetToken("a@x.cd", "T1")).toBe(false); // public request: deliver normally
    const holder: { email: string; token?: string } = { email: "A@x.cd" };
    resetLinkCapture.run(holder, () => {
      expect(captureResetToken("b@x.cd", "T2")).toBe(false); // another account: never captured
      expect(captureResetToken("a@x.cd", "T3")).toBe(true);
    });
    expect(holder.token).toBe("T3");
  });

  it("support WhatsApp link normalizes Congolese numbers", () => {
    expect(supportWhatsAppUrl("0971 234 567", "Bonjour")).toBe("https://wa.me/243971234567?text=Bonjour");
    expect(supportWhatsAppUrl("+243 97 123 4567", "a b")).toBe("https://wa.me/243971234567?text=a%20b");
    expect(supportWhatsAppUrl("00243971234567", "x")).toBe("https://wa.me/243971234567?text=x");
    expect(supportWhatsAppUrl("", "x")).toBeNull();
  });
});
