import { describe, expect, it } from "vitest";
import { renewalEvidenceInput } from "../renewal-acceptance";

describe("verified renewal acceptance evidence", () => {
  it.each(["signed_document", "client_email", "purchase_order"])(
    "accepts a trimmed one-line %s reference",
    (kind) => {
      expect(renewalEvidenceInput.parse({ kind, reference: "  UAT renewal evidence  " })).toEqual({
        kind,
        reference: "UAT renewal evidence",
      });
    },
  );

  it("rejects empty, multiline and overlong references", () => {
    expect(
      renewalEvidenceInput.safeParse({ kind: "signed_document", reference: " " }).success,
    ).toBe(false);
    expect(
      renewalEvidenceInput.safeParse({ kind: "signed_document", reference: "one\ntwo" }).success,
    ).toBe(false);
    expect(
      renewalEvidenceInput.safeParse({ kind: "client_email", reference: "x".repeat(256) }).success,
    ).toBe(false);
  });

  it("rejects model-supplied verification fields", () => {
    expect(
      renewalEvidenceInput.safeParse({
        kind: "purchase_order",
        reference: "PO-1",
        verified: true,
      }).success,
    ).toBe(false);
  });
});
