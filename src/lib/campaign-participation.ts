export type Participant = {
  person: string;
  registration: "registered" | "cancelled" | "unknown";
  attendance: "attended" | "unknown" | "no_show";
  unresolved: boolean;
  consultation: boolean;
};
export function summarizeParticipation(rows: Participant[], reportComplete: boolean) {
  const result = {
    registered: 0,
    cancelled: 0,
    active: 0,
    attendedRegistered: 0,
    noShow: 0,
    unresolved: 0,
    walkIns: 0,
    consultationRequests: 0,
    reportComplete,
  };
  for (const p of new Map(rows.map((row) => [row.person, row])).values()) {
    if (p.registration !== "unknown") result.registered++;
    if (p.registration === "cancelled") {
      result.cancelled++;
      continue;
    }
    if (!p.unresolved && p.consultation) result.consultationRequests++;
    if (p.registration === "unknown") {
      if (!p.unresolved && p.attendance === "attended") result.walkIns++;
      continue;
    }
    result.active++;
    if (p.unresolved) result.unresolved++;
    else if (p.attendance === "attended") result.attendedRegistered++;
    else if (reportComplete) result.noShow++;
    else result.unresolved++;
  }
  return result;
}
export type ParticipationSummary = ReturnType<typeof summarizeParticipation> & {
  asOf: string;
  reportVersion: number;
  openIssues: number;
};
