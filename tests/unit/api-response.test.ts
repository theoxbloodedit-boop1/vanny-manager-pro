import { describe, expect, it } from "vitest";
import { readApiResponse } from "@/lib/api-response";

describe("readApiResponse", () => {
  it("reads valid JSON", async () => {
    const result = await readApiResponse<{ ok: boolean }>(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
      "Action impossible",
    );
    expect(result).toEqual({ ok: true });
  });

  it("accepts an empty successful response without throwing a JSON parser error", async () => {
    const result = await readApiResponse(new Response(null, { status: 204 }), "Action impossible");
    expect(result).toBeNull();
  });

  it("uses the API error message when available", async () => {
    await expect(
      readApiResponse(new Response(JSON.stringify({ message: "Accès refusé" }), { status: 403 }), "Action impossible"),
    ).rejects.toThrow("Accès refusé");
  });

  it("reports a useful status when an error response has no JSON body", async () => {
    await expect(
      readApiResponse(new Response(null, { status: 500 }), "Action impossible"),
    ).rejects.toThrow("Action impossible (HTTP 500).");
  });

  it("does not expose a raw JSON syntax error for malformed success responses", async () => {
    await expect(
      readApiResponse(new Response("not json", { status: 200 }), "Action impossible"),
    ).rejects.toThrow("réponse illisible");
  });
});
