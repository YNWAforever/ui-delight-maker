import { useEffect, useState } from "react";
import { ClientOnly } from "@tanstack/react-router";
import { Sparkles } from "lucide-react";
import { LoginAuthForm } from "@/components/auth/login-auth-form";
import {
  WorkspaceAccessState,
  type WorkspaceAccessStateName,
} from "@/components/auth/workspace-access-state";
import { readOAuthQuery, resumeOAuthAuthorization } from "@/lib/auth/oauth-handoff";
import { signOut } from "@/server-functions/auth";

type LoginAuthPageProps = {
  authPath?: string;
  redirectTo?: string;
  title?: string;
  description?: string;
  accessState?: "anonymous" | "active" | WorkspaceAccessStateName;
  /** Server-resolved address for the unverified state; the page never accepts a typed email. */
  accessEmail?: string;
};

export function LoginAuthPage({
  authPath = "sign-in",
  redirectTo = "/",
  title = "Fimmick ClientOps",
  description,
  accessState = "anonymous",
  accessEmail,
}: LoginAuthPageProps) {
  const [signOutError, setSignOutError] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);

  // Signed-in visitors reach this page only to resume a pending authorization request.
  useEffect(() => {
    if (accessState !== "active") return;
    const query = readOAuthQuery();
    if (!query) {
      setResumeFailed(true);
      return;
    }
    let cancelled = false;
    void resumeOAuthAuthorization(query).then((url) => {
      if (cancelled) return;
      if (url) window.location.assign(url);
      else setResumeFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [accessState]);

  if (accessState === "active") {
    return (
      <main id="main-content" tabIndex={-1} className="grid min-h-screen place-items-center px-4">
        <p role={resumeFailed ? "alert" : "status"} className="max-w-sm text-center text-sm">
          {resumeFailed
            ? "This sign-in request could not be resumed. Return to the app and start the connection again."
            : "Resuming your connection…"}
        </p>
      </main>
    );
  }

  const isSignUp = authPath === "sign-up" && redirectTo.startsWith("/invite/");
  const supportingCopy =
    description ??
    (isSignUp
      ? "Use the invited email address to create your account. Access begins after invitation activation."
      : authPath === "forgot-password"
        ? "Enter your email to receive a password reset link."
        : authPath === "reset-password"
          ? "Set a new password for your invited account."
          : "Sign in with your administrator-invited account.");

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-background px-4"
    >
      <div className="w-full max-w-sm space-y-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-md bg-primary text-primary-foreground">
            <Sparkles className="h-6 w-6" />
          </div>
          <h1 className="text-xl font-semibold">{title}</h1>
          <p className="text-sm leading-6 text-muted-foreground">{supportingCopy}</p>
        </div>
        {accessState !== "anonymous" ? (
          <>
            <WorkspaceAccessState
              state={accessState}
              email={accessEmail}
              onSignOut={() => {
                void signOut()
                  .then(() => window.location.replace("/login"))
                  .catch(() => setSignOutError(true));
              }}
            />
            {signOutError && (
              <p role="alert" className="text-center text-sm text-destructive">
                Sign out failed. Please try again.
              </p>
            )}
          </>
        ) : (
          <>
            {/* The forms are small and ship with this page, but stay out of server HTML so a
                submit can never fall through to a native GET before handlers attach. */}
            <ClientOnly fallback={<LoginAuthFormSkeleton />}>
              <LoginAuthForm authPath={authPath} redirectTo={redirectTo} />
            </ClientOnly>
            {(authPath === "forgot-password" || authPath === "reset-password") && (
              <a
                href="/login/sign-in"
                className="block rounded-sm text-center text-sm font-medium text-primary underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Back to sign in
              </a>
            )}
          </>
        )}
      </div>
    </main>
  );
}

function LoginAuthFormSkeleton() {
  return (
    <div className="space-y-4" role="status" aria-label="Loading sign-in form">
      <p className="text-center text-sm text-muted-foreground">Loading sign-in form…</p>
      <div className="h-10 animate-pulse rounded-md bg-muted" />
      <div className="h-10 animate-pulse rounded-md bg-muted" />
      <div className="h-10 animate-pulse rounded-md bg-muted" />
    </div>
  );
}
