import { it, expect } from "vitest";
import { selectAudience, type AudienceMember } from "@/lib/campaign-audience";
const m = (i: number): AudienceMember => ({
  id: String(i),
  email: "p" + i + "@test.invalid",
  whatsapp: "+852" + (60000000 + i),
  emailAllowed: i < 22,
  whatsappAllowed: i >= 20 && i < 32,
  preferred: "email",
  suppressed: false,
  registration: "unknown",
  attendance: "unknown",
  unresolved: false,
});
it("deduplicates channels for an email and WhatsApp invitation", () => {
  const chosen = selectAudience(
    Array.from({ length: 50 }, (_, i) => m(i)),
    { channels: ["email", "whatsapp"], purpose: "invitation" },
  );
  expect(chosen.summary).toMatchObject({ email: 22, whatsapp: 10, overlap: 2, excluded: 18 });
});
it("holds ambiguous, opted-out, duplicate and registered recipients", () => {
  const a = m(0);
  const p = { purpose: "invitation" as const, channels: ["email" as const] };
  for (const patch of [
    { suppressed: true },
    { unresolved: true },
    { registration: "registered" as const },
    { registration: "cancelled" as const },
    { emailAllowed: false },
  ]) {
    expect(selectAudience([{ ...a, ...patch }], p).recipients).toHaveLength(0);
  }
  expect(selectAudience([a, { ...a, id: "2" }], p).recipients).toHaveLength(0);
  expect(selectAudience([a], p).summary.email).toBe(1);
});
it("does not treat registration as confirmed attendance", () => {
  const a = { ...m(0), registration: "registered" as const };
  for (const purpose of ["thanks", "recording"] as const)
    expect(selectAudience([a], { purpose, channels: ["email"] }).recipients).toHaveLength(0);
  expect(
    selectAudience([a], { purpose: "logistics", channels: ["email"] }).recipients,
  ).toHaveLength(1);
});
