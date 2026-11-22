import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/invite/$token/complete")({
  loader: ({ params }) => {
    throw redirect({ to: "/invite/$token", params: { token: params.token } });
  },
});
