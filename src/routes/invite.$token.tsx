import { Link, createFileRoute } from "@tanstack/react-router";
import { AlertTriangle, LogIn } from "lucide-react";
import { InviteActivationForm } from "@/components/auth/invite-activation-form";
import {
  acceptUserInvitation,
  getInvitationLandingState,
} from "@/server-functions/admin-invitations";

export const Route = createFileRoute("/invite/$token")({
  head: () => ({
    meta: [{ title: "Accept invitation - Fimmick ClientOps" }],
  }),
  loader: async ({ params }) => {
    try {
      return await getInvitationLandingState({ data: { token: params.token } });
    } catch {
      return { state: "unavailable" as const };
    }
  },
  component: InvitationPage,
});

function roleLabel(role: string) {
  return role
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function InvitationUnavailable({ state }: { state: "expired" | "used" | "unavailable" }) {
  const message = {
    expired: "This invitation has expired. Ask your administrator for a new invitation.",
    used: "This invitation has already been used. Sign in with your account or ask your administrator for help.",
    unavailable:
      "This invitation is invalid or revoked. Ask your administrator for a new invitation.",
  }[state];
  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-background px-4"
    >
      <section className="w-full max-w-md text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-md bg-destructive/10 text-tone-danger-fg">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        <h1 className="mt-5 text-2xl font-semibold">Invitation unavailable</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{message}</p>
        <Link
          to="/login"
          className="mt-6 inline-flex items-center gap-2 rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent"
        >
          <LogIn className="h-4 w-4" aria-hidden="true" />
          Go to sign in
        </Link>
      </section>
    </main>
  );
}

function InvitationPage() {
  const data = Route.useLoaderData();
  const { token } = Route.useParams();

  if (data.state !== "ready") {
    return <InvitationUnavailable state={data.state} />;
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-background px-4 py-8"
    >
      <section aria-labelledby="invite-heading" className="w-full max-w-sm space-y-6">
        <div>
          <h1 id="invite-heading" className="text-2xl font-semibold">
            Join Fimmick ClientOps
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Invited as {roleLabel(data.preview.intendedRole)}
          </p>
        </div>
        <InviteActivationForm
          key={token}
          email={data.preview.email}
          onActivate={async () => {
            await acceptUserInvitation({ data: { token } });
            window.location.replace("/account?welcome=1");
          }}
        />
      </section>
    </main>
  );
}
