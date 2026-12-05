import { describe, expect, it } from "vitest";
import { diagnosticRef, toHttpError } from "../../src/server/http";

describe("500 diagnostic reference (French, data-free)", () => {
  it("Postgres error wrapped by drizzle → SQLSTATE + identifier", () => {
    const pg = Object.assign(new Error('column "qty_base" of relation "sales_items" does not exist'), { code: "42703" });
    const wrapped = Object.assign(new Error("Failed query: insert into ... params: secret-value"), { cause: pg });
    const err = toHttpError(wrapped);
    expect(err.status).toBe(500);
    expect(err.message).toMatch(/^Le serveur a rencontré un problème/);
    expect(err.message).toMatch(/PG-42703 qty_base · [0-9A-Z]{6}$/);
    expect(err.message).not.toContain("secret-value");
  });
  it("permission denied uses the table name", () => {
    expect(diagnosticRef(Object.assign(new Error('permission denied for table sales_items'), { code: "42501", table: "sales_items" }))).toMatch(/^PG-42501 sales_items · /);
  });
  it("plain JS error → class name only", () => {
    expect(diagnosticRef(new TypeError("Cannot read properties of undefined (reading 'qty')"))).toMatch(/^TypeError · [0-9A-Z]{6}$/);
  });
});

describe("500 diagnostic — database unreachable", () => {
  it("pool connect timeout wrapped by drizzle → DB-CONNEXION", () => {
    const cause = new Error("timeout exceeded when trying to connect");
    const wrapped = Object.assign(new Error('Failed query: select count(*) from "member"'), { cause });
    expect(diagnosticRef(wrapped)).toMatch(/^DB-CONNEXION · [0-9A-Z]{6}$/);
  });
});

describe("500 diagnostic — unquoted identifiers", () => {
  it("permission denied for table X (no quotes, no table field) → X", () => {
    expect(diagnosticRef(Object.assign(new Error("permission denied for table expenses"), { code: "42501" }))).toMatch(/^PG-42501 expenses · /);
    expect(diagnosticRef(Object.assign(new Error("permission denied for function unaccent"), { code: "42501" }))).toMatch(/^PG-42501 unaccent · /);
  });
});
