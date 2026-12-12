import { expect, it } from "vitest";
import { summarizeParticipation, type Participant } from "@/lib/campaign-participation";
const people: Participant[] = Array.from({ length: 100 }, (_, i) => ({
  person: String(i),
  registration: i >= 95 ? "cancelled" : "registered",
  attendance: i < 70 ? "attended" : "unknown",
  unresolved: i >= 90 && i < 95,
  consultation: i < 8,
}));
it("never counts a registration as attendance or infers absence before finalization", () => {
  expect(summarizeParticipation(people, false)).toMatchObject({
    registered: 100,
    active: 95,
    attendedRegistered: 70,
    noShow: 0,
    unresolved: 25,
    cancelled: 5,
  });
});
it("deduplicates joins and excludes cancellations, walk-ins and unresolved matches", () => {
  const data = [
    ...people,
    people[0],
    { ...people[0], person: "guest", registration: "unknown" as const, consultation: false },
  ];
  expect(summarizeParticipation(data, true)).toMatchObject({
    registered: 100,
    active: 95,
    attendedRegistered: 70,
    noShow: 20,
    unresolved: 5,
    cancelled: 5,
    walkIns: 1,
    consultationRequests: 8,
  });
});
