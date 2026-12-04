import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { urlsFor, startPostgres, stopPostgres } from "./pg-harness";
import { getAuth, resetAuth } from "../../src/auth";
import { closeAuthDb } from "../../src/auth/db";
import { closeTenantPool } from "../../src/db/tenant";
import { runOnboarding } from "../../src/server/onboarding";
import { createProduct, listProducts, updateProduct } from "../../src/server/catalog";
import { getOrgBranding, setOrgBranding } from "../../src/server/branding";
import { takeCapturedMails } from "../../src/server/email";
import { GET as getImageRoute } from "../../src/app/api/products/[id]/image/route";

/**
 * Audit F2 — stored XSS via SVG product photos / logos, on the real stack.
 *
 *   - new SVG uploads are refused (product create/update + logo), also when
 *     smuggled under a raster MIME label;
 *   - a declared MIME that does not match the bytes is refused;
 *   - PNG still works end-to-end; the route serves the DETECTED type with
 *     `Content-Security-Policy: default-src 'none'; sandbox`;
 *   - LEGACY rows (SVG stored before the fix) keep working: the image is
 *     still served (safely sandboxed) and an org with an SVG logo can still
 *     save its name/colour because the unchanged logo is not re-validated.
 */

const TEST_SECRET = "images-integration-secret-not-for-prod-0123456789abcd";
let admin: Pool;

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]);
const EVIL_SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg"><script>fetch('/api/members/role',{method:'POST'})</script></svg>`,
);
const dataUrl = (mime: string, bytes: Buffer) => `data:${mime};base64,${bytes.toString("base64")}`;

async function signup(name: string, email: string) {
  const res = (await getAuth().api.signUpEmail({
    body: { name, email, password: "S3cure!pass" },
    asResponse: true,
    returnHeaders: true,
  })) as unknown as Response;
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("signup did not set a session cookie");
  return { headers: new Headers({ cookie }) };
}

async function verifyEmail(email: string) {
  const mail = takeCapturedMails().filter((m) => m.to === email).pop();
  if (!mail?.token) throw new Error(`no verification mail for ${email}`);
  await getAuth().api.verifyEmail({ query: { token: mail.token } });
}

async function fetchImage(headers: Headers, productId: string) {
  const req = new Request(`http://localhost:3000/api/products/${productId}/image`, { headers });
  return getImageRoute(req, { params: Promise.resolve({ id: productId }) });
}

const { APP_URL, AUTH_URL } = urlsFor("images");

beforeAll(async () => {
  admin = await startPostgres("images");
  process.env.DATABASE_URL = APP_URL;
  process.env.AUTH_DATABASE_URL = AUTH_URL;
  process.env.BETTER_AUTH_SECRET = TEST_SECRET;
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
  process.env.MAIL_TRANSPORT = "capture";
  void getAuth();
}, 180_000);

afterAll(async () => {
  await closeAuthDb().catch(() => {});
  await closeTenantPool().catch(() => {});
  resetAuth();
  if (admin) await stopPostgres(admin);
});

describe("audit F2 — images (stored XSS)", () => {
  let owner: Awaited<ReturnType<typeof signup>>;
  let orgId: string;
  let pngProductId: string;

  it("setup: verified owner with an organization", async () => {
    owner = await signup("Alice Image", "alice-image@example.cd");
    await verifyEmail("alice-image@example.cd");
    const onb = await runOnboarding(owner.headers, {
      name: "Boutique Image",
      slug: "boutique-image",
      sector: "boutique",
      baseCurrency: "USD",
      firstBranchName: "Centre",
    });
    orgId = onb.orgId;
  });

  it("refuses an SVG product photo (declared as SVG)", async () => {
    await expect(
      createProduct(owner.headers, { name: "Piège", imageUrl: dataUrl("image/svg+xml", EVIL_SVG), prices: { USD: 100 } }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IMAGE" });
  });

  it("refuses SVG bytes smuggled under image/png", async () => {
    await expect(
      createProduct(owner.headers, { name: "Piège 2", imageUrl: dataUrl("image/png", EVIL_SVG), prices: { USD: 100 } }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IMAGE" });
  });

  it("refuses a declared MIME that does not match the bytes", async () => {
    await expect(
      createProduct(owner.headers, { name: "Faux PNG", imageUrl: dataUrl("image/png", JPEG), prices: { USD: 100 } }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IMAGE" });
  });

  it("PNG still works: created, listed with hasImage, served with detected type + sandbox CSP", async () => {
    const { id } = await createProduct(owner.headers, {
      name: "Sac",
      imageUrl: dataUrl("image/png", PNG),
      prices: { USD: 2500 },
    });
    pngProductId = id;

    const list = (await listProducts(owner.headers, new URLSearchParams())) as Array<{ id: string; hasImage: boolean }>;
    expect(list.find((p) => p.id === id)?.hasImage).toBe(true);

    const res = await fetchImage(owner.headers, id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-disposition")).toBe('inline; filename="image.png"');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("refuses an SVG on product update; other fields still update", async () => {
    await expect(
      updateProduct(owner.headers, pngProductId, { imageUrl: dataUrl("image/svg+xml", EVIL_SVG) }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_IMAGE" });
    await expect(updateProduct(owner.headers, pngProductId, { name: "Sac cuir" })).resolves.toBeDefined();
  });

  it("legacy SVG stored before the fix: still served, but sandboxed (no script origin)", async () => {
    // Simulate a row written by the old code — even with a lying label.
    await admin.query(`UPDATE products SET image_url = $1 WHERE id = $2`, [
      dataUrl("text/html", EVIL_SVG),
      pngProductId,
    ]);
    const res = await fetchImage(owner.headers, pngProductId);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/svg+xml"); // detected, never text/html
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  it("error responses carry the same hardening headers", async () => {
    const res = await fetchImage(new Headers(), pngProductId);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
  });

  it("logo: new SVG refused, PNG accepted", async () => {
    await expect(
      setOrgBranding(owner.headers, { logoUrl: dataUrl("image/svg+xml", EVIL_SVG) }),
    ).rejects.toMatchObject({ status: 400, code: "INVALID_LOGO" });
    const b = await setOrgBranding(owner.headers, { logoUrl: dataUrl("image/png", PNG) });
    expect(b.logoUrl).toBe(dataUrl("image/png", PNG));
    const cleared = await setOrgBranding(owner.headers, { logoUrl: null });
    expect(cleared.logoUrl).toBeNull();
  });

  it("logo: an org with a LEGACY SVG logo can still save its name/colour (panel re-sends the logo)", async () => {
    const legacy = dataUrl("image/svg+xml", Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>`));
    await admin.query(`UPDATE organizations SET logo_url = $1 WHERE id = $2`, [legacy, orgId]);

    // Exactly what branding-panel.tsx sends on "Enregistrer".
    const b = await setOrgBranding(owner.headers, { brandName: "Ma Marque", logoUrl: legacy, brandColor: "#112233" });
    expect(b.brandName).toBe("Ma Marque");
    expect(b.brandColor).toBe("#112233");
    expect(b.logoUrl).toBe(legacy); // untouched

    // But REPLACING it with another SVG is refused.
    const other = dataUrl("image/svg+xml", EVIL_SVG);
    await expect(setOrgBranding(owner.headers, { logoUrl: other })).rejects.toMatchObject({ code: "INVALID_LOGO" });
    expect((await getOrgBranding(owner.headers)).logoUrl).toBe(legacy);
  });
});
