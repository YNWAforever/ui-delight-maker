import { useState } from "react";
import { AuthView } from "@neondatabase/auth-ui";

import { NeonAuthProvider } from "@/components/auth/neon-auth-provider";
import { WorkspaceAccessState } from "@/components/auth/workspace-access-state";

type LoginAuthFormProps = {
  authPath: string;
  redirectTo: string;
};

export function LoginAuthForm({ authPath, redirectTo }: LoginAuthFormProps) {
  const [verificationEmail, setVerificationEmail] = useState<string>();
  const invitationSignUp = authPath === "sign-up" && /^\/invite\/[^/]+\/complete$/.test(redirectTo);
  const viewPath = invitationSignUp
    ? "sign-up"
    : authPath === "forgot-password" || authPath === "reset-password"
      ? authPath
      : "sign-in";

  if (viewPath === "sign-in" && verificationEmail) {
    return (
      <WorkspaceAccessState
        state="unverified"
        email={verificationEmail}
        onSignOut={() => setVerificationEmail(undefined)}
      />
    );
  }

  return (
    <NeonAuthProvider
      onEmailVerificationRequired={viewPath === "sign-in" ? setVerificationEmail : undefined}
      redirectTo={redirectTo}
      emailOTP={false}
      basePath="/login"
      signUp={invitationSignUp}
    >
      <AuthView path={viewPath} cardFooter={false} />
    </NeonAuthProvider>
  );
}
