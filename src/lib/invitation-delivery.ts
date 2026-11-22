type Delivery = { delivered?: unknown; reason?: unknown };
type InvitationResult = {
  inviteUrl?: unknown;
  delivered?: unknown;
  delivery?: Delivery | null;
  invitation?: { email?: unknown; expires_at?: unknown } | null;
  email?: unknown;
  message?: unknown;
  pendingInvitationId?: unknown;
};

function readResults(result: unknown): InvitationResult[] {
  return Array.isArray(result)
    ? result.map((entry) => (entry && typeof entry === "object" ? entry : {}))
    : [];
}

function isEmailRequested(entry: InvitationResult) {
  return typeof entry.delivered === "boolean"
    ? entry.delivered
    : entry.delivery?.delivered === true;
}

export function countUndelivered(result: unknown): { total: number; undelivered: number } {
  const entries = readResults(result).filter((entry) => typeof entry.message !== "string");
  return {
    total: entries.length,
    undelivered: entries.filter((entry) => !isEmailRequested(entry)).length,
  };
}

export function describeDelivery(result: unknown, requested: number): string {
  const { total, undelivered } = countUndelivered(result);
  const issues = readInvitationIssues(result).length;
  if (total === 0 && issues === 0) {
    return `${requested} invitation${requested === 1 ? "" : "s"} submitted. Check the results before sharing.`;
  }
  const created = `${total} invitation${total === 1 ? "" : "s"} created.`;
  if (issues) return `${created} ${issues} ${issues === 1 ? "needs" : "need"} attention.`;
  if (undelivered === 0) return `${created} Invitation email requested.`;
  if (undelivered === total)
    return `${created} Copy the activation links below to share with staff.`;
  return `${created} ${undelivered} could not be emailed. Copy their activation links below.`;
}

export type ActivationLink = {
  email: string;
  url: string;
  expiresAt: string | null;
  delivery?: "requested" | "unavailable" | "failed";
};

export function readActivationLinks(result: unknown): ActivationLink[] {
  return readResults(result).flatMap((entry) => {
    if (typeof entry.inviteUrl !== "string" || !isActivationUrl(entry.inviteUrl)) return [];
    const delivery = isEmailRequested(entry)
      ? "requested"
      : entry.delivery?.reason === "dispatch_failed"
        ? "failed"
        : "unavailable";
    return [
      {
        email: typeof entry.invitation?.email === "string" ? entry.invitation.email : "",
        url: entry.inviteUrl,
        expiresAt:
          typeof entry.invitation?.expires_at === "string" ? entry.invitation.expires_at : null,
        delivery,
      },
    ];
  });
}

type InvitationIssue = { email: string; message: string; pendingInvitationId?: string };

export function readInvitationIssues(result: unknown): InvitationIssue[] {
  return readResults(result).flatMap((entry) =>
    typeof entry.email === "string" && typeof entry.message === "string"
      ? [
          {
            email: entry.email,
            message: entry.message,
            pendingInvitationId:
              typeof entry.pendingInvitationId === "string" ? entry.pendingInvitationId : undefined,
          },
        ]
      : [],
  );
}

function isActivationUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      /^\/invite\/[^/]+$/.test(url.pathname)
    );
  } catch {
    return false;
  }
}
