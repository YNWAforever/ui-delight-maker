import { describe, expect, it } from "vitest";
import {
  countUndelivered,
  describeDelivery,
  readActivationLinks,
  readInvitationIssues,
} from "../invitation-delivery";

const invitation = {
  id: "invitation-1",
  email: "staff@example.com",
  expires_at: "2026-11-25T02:00:00Z",
};
const inviteUrl = "https://clientops.example/invite/fixture-token";
const delivered = { invitation, inviteUrl, delivery: { delivered: true } };
const unavailable = {
  invitation,
  inviteUrl,
  delivery: { delivered: false, reason: "missing_webhook" },
};
const failed = { invitation, inviteUrl, delivery: { delivered: false, reason: "dispatch_failed" } };
const pending = {
  email: "pending@example.com",
  message: "Pending invitation exists",
  pendingInvitationId: "invitation-2",
};

describe("invitation results", () => {
  it("retains links with their dispatch status", () => {
    const links = readActivationLinks([delivered, unavailable, failed]);
    expect(links.map((link) => link.delivery)).toEqual(["requested", "unavailable", "failed"]);
    expect(links[0]).toMatchObject({
      email: invitation.email,
      url: inviteUrl,
      expiresAt: invitation.expires_at,
    });
    expect(countUndelivered([delivered, unavailable, failed])).toEqual({
      total: 3,
      undelivered: 2,
    });
  });

  it("reports mixed results and preserves the scoped pending invitation ID", () => {
    expect(describeDelivery([unavailable, pending], 2)).toBe(
      "1 invitation created. 1 needs attention.",
    );
    expect(readInvitationIssues([unavailable, pending])).toEqual([pending]);
    expect(describeDelivery([delivered, failed], 2)).toContain("1 could not be emailed");
    expect(describeDelivery([unavailable], 1)).toContain("Copy the activation links");
  });

  it("reports a successful email request without claiming delivery to the recipient", () => {
    expect(describeDelivery([delivered], 1)).toBe(
      "1 invitation created. Invitation email requested.",
    );
    expect(describeDelivery(undefined, 3)).toContain("Check the results");
    expect(countUndelivered([null, 7, "sent"])).toEqual({ total: 3, undelivered: 3 });
  });

  it("ignores links outside the invitation landing path", () => {
    for (const url of [
      "javascript:alert(1)",
      "https://clientops.example/admin/people",
      "https://clientops.example/invite/token/complete",
      "https://name@clientops.example/invite/token",
      42,
      undefined,
    ]) {
      expect(readActivationLinks([{ ...unavailable, inviteUrl: url }])).toEqual([]);
    }
  });
});
