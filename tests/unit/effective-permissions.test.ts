import { describe, expect, it } from "vitest";
import { DELEGABLE_PERMISSIONS, effectivePermissions, isDelegable } from "../../src/server/rbac/permissions";

describe("0023 — effectivePermissions (role ∪ grants − denies)", () => {
  it("no adjustment = the role defaults (cashier now reads the catalogue)", () => {
    const p = effectivePermissions("cashier", null);
    expect(p.has("products.view")).toBe(true);
    expect(p.has("sales.discount")).toBe(false);
  });
  it("grants add, denies remove — only delegable codes", () => {
    const p = effectivePermissions("seller", { grants: ["sales.discount", "members.manage"], denies: ["customers.manage"] });
    expect(p.has("sales.discount")).toBe(true);
    expect(p.has("members.manage")).toBe(false); // never delegable
    expect(p.has("customers.manage")).toBe(false);
  });
  it("the owner is never restricted", () => {
    const p = effectivePermissions("owner", { grants: [], denies: ["sales.cancel", "cash.view"] });
    expect(p.has("sales.cancel")).toBe(true);
    expect(p.has("cash.view")).toBe(true);
  });
  it("sensitive rights are not delegable", () => {
    for (const p of ["members.manage", "members.invite", "org.settings.manage", "branches.manage", "vault.manage", "audit.view"]) {
      expect(isDelegable(p)).toBe(false);
    }
    expect(DELEGABLE_PERMISSIONS).toContain("sales.discount");
  });
});
