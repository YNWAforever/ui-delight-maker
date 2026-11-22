import { createServerFn } from "@tanstack/react-start";
import { workFiltersSchema } from "@/lib/work-overview";
import { loadRequestAuthorization, requireAnyCapability } from "@/server/auth/authorization.server";
import { readWorkOverview } from "@/server/read-models/work-overview";

export const getWorkOverview = createServerFn({ method: "GET" })
  .validator(workFiltersSchema)
  .handler(async ({ data }) => {
    const context = await loadRequestAuthorization();
    await requireAnyCapability(
      ["quotes.view", "job_sheets.view", "leads.view", "tasks.view", "approvals.view"],
      {},
      context,
    );
    return readWorkOverview(context, data);
  });
