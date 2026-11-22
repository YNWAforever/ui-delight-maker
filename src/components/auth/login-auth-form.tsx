import { useState } from "react";
import { Card, CardContent, CardDescription, CardFooter, CardHeader } from "@/components/ui/card";
import { WorkspaceAccessState } from "@/components/auth/workspace-access-state";
import {
  ForgotPasswordForm,
  ResetPasswordForm,
  SignInForm,
  SignUpForm,
} from "@/components/auth/auth-forms";
import { authViewHref } from "@/lib/auth/auth-navigation";

type LoginAuthFormProps = {
  authPath: string;
  redirectTo: string;
};

type AuthViewName = "sign-in" | "sign-up" | "forgot-password" | "reset-password";

const VIEW_COPY: Record<AuthViewName, { title: string; description: string }> = {
  "sign-in": { title: "Sign In", description: "Enter your email below to login to your account" },
  "sign-up": { title: "Sign Up", description: "Enter your information to create an account" },
  "forgot-password": {
    title: "Forgot Password",
    description: "Enter your email to reset your password",
  },
  "reset-password": { title: "Reset Password", description: "Enter your new password below" },
};

/**
 * Self sign-up exists only to finish an administrator invitation: the `sign-up` view is offered
 * when the page will continue to `/invite/<token>/complete`, and every other path falls back to
 * sign in. The proxy separately refuses addresses outside @fimmick.com.
 */
function resolveAuthView(authPath: string, redirectTo: string): AuthViewName {
  if (authPath === "sign-up" && /^\/invite\/[^/]+\/complete$/.test(redirectTo)) return "sign-up";
  if (authPath === "forgot-password" || authPath === "reset-password") return authPath;
  return "sign-in";
}

export function LoginAuthForm({ authPath, redirectTo }: LoginAuthFormProps) {
  const [verificationEmail, setVerificationEmail] = useState<string>();
  const view = resolveAuthView(authPath, redirectTo);
  const copy = VIEW_COPY[view];

  if (view === "sign-in" && verificationEmail) {
    return (
      <WorkspaceAccessState
        state="unverified"
        email={verificationEmail}
        onSignOut={() => setVerificationEmail(undefined)}
      />
    );
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <h2 className="text-lg font-semibold leading-none tracking-tight md:text-xl">
          {copy.title}
        </h2>
        <CardDescription className="text-xs md:text-sm">{copy.description}</CardDescription>
      </CardHeader>
      <CardContent>
        {view === "sign-in" && (
          <SignInForm redirectTo={redirectTo} onEmailVerificationRequired={setVerificationEmail} />
        )}
        {view === "forgot-password" && <ForgotPasswordForm />}
        {view === "reset-password" && <ResetPasswordForm />}
        {view === "sign-up" && <SignUpForm redirectTo={redirectTo} />}
      </CardContent>
      {view === "sign-up" && (
        <CardFooter className="justify-center gap-1.5 text-sm text-muted-foreground">
          Already have an account?
          <a
            href={authViewHref("sign-in")}
            className="rounded-sm text-foreground underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Sign In
          </a>
        </CardFooter>
      )}
    </Card>
  );
}
