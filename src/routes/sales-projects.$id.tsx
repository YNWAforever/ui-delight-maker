import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";

import { SalesProject } from "@/components/sales/sales-project";

const searchSchema = z.object({ receipt: z.uuid().optional() });

export const Route = createFileRoute("/sales-projects/$id")({
  validateSearch: (search): { receipt?: string } => {
    const parsed = searchSchema.safeParse(search);
    return parsed.success ? parsed.data : {};
  },
  head: () => ({ meta: [{ title: "Sales project · FIMMICK ClientOps" }] }),
  component: SalesProjectRoute,
});

function SalesProjectRoute() {
  const { id } = Route.useParams();
  const { receipt } = Route.useSearch();
  const { profile } = Route.useRouteContext();
  if (!profile) return <p role="alert">Sign in to view this sales project.</p>;
  return (
    <SalesProject
      key={profile.id + ":" + id}
      actorId={profile.id}
      projectId={id}
      receiptId={receipt}
    />
  );
}
