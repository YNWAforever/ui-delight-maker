import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  require: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  move: vi.fn(),
}));
vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    let validate = (data: unknown) => data;
    const chain = {
      validator(next: (data: unknown) => unknown) {
        validate = next;
        return chain;
      },
      handler<T extends ({ data }: { data: never }) => unknown>(handler: T) {
        return ({ data }: { data?: unknown } = {}) => handler({ data: validate(data) } as never);
      },
    };
    return chain;
  },
}));
vi.mock("@/server/auth/authorization.server", () => ({
  loadRequestAuthorization: mocks.load,
  requireCapability: mocks.require,
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ requireNeonAuthSession: vi.fn() }));
vi.mock("@/server/repositories/leads", () => ({
  listLeadsPage: vi.fn(),
  listLeads: vi.fn(),
  createLead: mocks.create,
  updateLead: mocks.update,
  getLeadWithActivity: vi.fn(),
  moveLeadStage: mocks.move,
  convertWonLeadToEngagement: vi.fn(),
}));
vi.mock("@/server/repositories/agent-policy", () => ({ loadAgentPolicies: vi.fn() }));
vi.mock("@/server/repositories/agent-runs", () => ({
  createAgentRun: vi.fn(),
  findActiveRun: vi.fn(),
  updateAgentRunResult: vi.fn(),
}));

import { createLead, moveLeadStage, updateLead } from "../leads";

const LEAD = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "22222222-2222-4222-8222-222222222222";
const CAMPAIGN = "33333333-3333-4333-8333-333333333333";
const context = { actor: { profileId: "actor-1" } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.load.mockResolvedValue(context);
  mocks.require.mockResolvedValue({});
  mocks.create.mockResolvedValue({ id: LEAD });
  mocks.update.mockResolvedValue({ id: LEAD });
  mocks.move.mockResolvedValue({ id: LEAD });
});

describe("createLead", () => {
  it("authorizes every linked parent and the assignee before writing", async () => {
    await createLead({
      data: {
        company_name: " Acme ",
        account_id: ACCOUNT,
        source_campaign_id: CAMPAIGN,
        assigned_to: "owner-9",
      },
    });

    expect(mocks.require).toHaveBeenCalledWith("leads.create", {}, context);
    expect(mocks.require).toHaveBeenCalledWith(
      "leads.create",
      { resourceType: "account", resourceId: ACCOUNT },
      context,
    );
    expect(mocks.require).toHaveBeenCalledWith(
      "leads.create",
      { resourceType: "campaign", resourceId: CAMPAIGN },
      context,
    );
    expect(mocks.require).toHaveBeenCalledWith(
      "leads.create",
      { ownerProfileId: "owner-9" },
      context,
    );
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ company_name: "Acme", source: null, contact_email: null }),
    );
  });

  it("does not write when a linked parent is out of scope", async () => {
    mocks.require.mockImplementation(async (_capability, target: { resourceType?: string }) => {
      if (target.resourceType === "account") throw new Error("Forbidden");
      return {};
    });

    await expect(
      createLead({ data: { company_name: "Acme", account_id: ACCOUNT } }),
    ).rejects.toThrow("Forbidden");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("rejects malformed input before any authorization or write", async () => {
    for (const data of [
      {},
      { company_name: "   " },
      { company_name: "Acme", contact_email: "not-an-email" },
      { company_name: "Acme", source: "fax" },
      { company_name: "Acme", account_id: "not-a-uuid" },
      { company_name: "Acme", status: "won" },
    ]) {
      await expect(async () => createLead({ data })).rejects.toThrow();
    }
    expect(mocks.require).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("updateLead", () => {
  it("authorizes the lead, its new parents and the new assignee", async () => {
    await updateLead({
      data: { id: LEAD, updates: { account_id: ACCOUNT, assigned_to: "owner-9" } },
    });

    expect(mocks.require).toHaveBeenCalledWith(
      "leads.update",
      { resourceType: "lead", resourceId: LEAD },
      context,
    );
    expect(mocks.require).toHaveBeenCalledWith(
      "leads.update",
      { resourceType: "account", resourceId: ACCOUNT },
      context,
    );
    expect(mocks.require).toHaveBeenCalledWith(
      "leads.update",
      { ownerProfileId: "owner-9" },
      context,
    );
    expect(mocks.update).toHaveBeenCalledWith(LEAD, {
      account_id: ACCOUNT,
      assigned_to: "owner-9",
    });
  });

  it("refuses status and qualification edits so they cannot skip the stage log", async () => {
    await expect(async () =>
      updateLead({ data: { id: LEAD, updates: { status: "won" } } }),
    ).rejects.toThrow();
    await expect(async () =>
      updateLead({ data: { id: LEAD, updates: { qualification_data: {} } } }),
    ).rejects.toThrow();
    await expect(async () => updateLead({ data: { id: LEAD, updates: {} } })).rejects.toThrow();
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("moveLeadStage", () => {
  it("logs the move under the authorized actor", async () => {
    await moveLeadStage({ data: { id: LEAD, status: "qualified" } });
    expect(mocks.move).toHaveBeenCalledWith({
      id: LEAD,
      status: "qualified",
      reason: undefined,
      actorId: "actor-1",
    });
  });

  it("rejects unknown statuses", async () => {
    await expect(async () =>
      moveLeadStage({ data: { id: LEAD, status: "archived" } }),
    ).rejects.toThrow();
    expect(mocks.move).not.toHaveBeenCalled();
  });
});
