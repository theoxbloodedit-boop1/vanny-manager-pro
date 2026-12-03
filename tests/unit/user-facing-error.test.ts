import { describe, expect, it } from "vitest";
import { userFacingError } from "../../src/lib/user-facing-error";

describe("userFacingError", () => {
  it("translates the legacy approval block into a French next step", () => {
    const english = "This account's verification (manual approval) is not in effect; protected operations are blocked.";
    expect(userFacingError(english)).toContain("Demandez à l’équipe VANNY");
    expect(userFacingError(english)).not.toContain("manual approval");
  });

  it("leaves unrelated API errors unchanged", () => {
    expect(userFacingError("Produit introuvable.")).toBe("Produit introuvable.");
  });
});
