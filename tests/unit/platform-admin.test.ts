import { afterEach, describe, expect, it } from "vitest";
import { isAuthorizedPlatformAdmin } from "../../src/server/platform";

const originalAllowlist = process.env.PLATFORM_ADMIN_EMAILS;

afterEach(() => {
  if (originalAllowlist === undefined) delete process.env.PLATFORM_ADMIN_EMAILS;
  else process.env.PLATFORM_ADMIN_EMAILS = originalAllowlist;
});

describe("SaaS platform-admin allowlist", () => {
  it("fails closed when unset or empty", () => {
    delete process.env.PLATFORM_ADMIN_EMAILS;
    expect(isAuthorizedPlatformAdmin("admin@example.com")).toBe(false);
    process.env.PLATFORM_ADMIN_EMAILS = "  ";
    expect(isAuthorizedPlatformAdmin("admin@example.com")).toBe(false);
  });

  it("matches only explicit emails, case-insensitively", () => {
    process.env.PLATFORM_ADMIN_EMAILS = "saas@example.com, Owner@Example.org";
    expect(isAuthorizedPlatformAdmin("SAAS@example.com")).toBe(true);
    expect(isAuthorizedPlatformAdmin("owner@example.org")).toBe(true);
    expect(isAuthorizedPlatformAdmin("operator@example.com")).toBe(false);
  });
});
