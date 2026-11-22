import { createServerFn } from "@tanstack/react-start";
import { loadRequestAuthorization, requireAnyCapability } from "@/server/auth/authorization.server";
import { searchWorkspace as searchWorkspaceInNeon } from "@/server/repositories/workspace-search";

export const searchWorkspace = createServerFn({ method: "GET" })
  .validator((data: unknown) => data as { query: string; limit?: number })
  .handler(async ({ data }) => {
    // Each search branch applies its own row visibility after this workspace-level gate.
    const context = await loadRequestAuthorization();
    await requireAnyCapability(
      [
        "accounts.view",
        "contacts.view",
        "leads.view",
        "quotes.view",
        "tasks.view",
        "job_sheets.view",
      ],
      {},
      context,
    );
    return searchWorkspaceInNeon(data.query.trim(), data.limit ?? 20, context);
  });
