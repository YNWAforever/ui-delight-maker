import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { z } from "zod";
import { Button } from "@/components/ui/button";
import { AuthField, AuthNoticeMessage } from "@/components/auth/auth-form-fields";
import { useAuthForm } from "@/components/auth/use-auth-form";
import {
  authViewHref,
  consumeAuthNotice,
  currentSearch,
  navigateTo,
  resolveRedirectTarget,
  searchWithoutResetToken,
  storeAuthNotice,
  type AuthNotice,
} from "@/lib/auth/auth-navigation";
import { AuthRequestError, authErrorText, postAuthRequest } from "@/lib/auth/auth-requests";
import { authorizationUrlFrom, oauthSignInBody, readOAuthQuery } from "@/lib/auth/oauth-handoff";
import { crmQueryKeys } from "@/lib/query-keys";

/**
 * The four Neon Auth views the app offers, rebuilt without `@neondatabase/auth-ui`.
 *
 * Copy, endpoints and payloads match what the kit sent through the same-origin proxy:
 * sign in (`sign-in/email`), forgot password (`request-password-reset`, continuing to
 * `/login/reset-password` on this origin), reset password (`reset-password` with the emailed
 * `token`) and invitation sign-up (`sign-up/email`). Errors are shown inline instead of in a
 * toast, and the success messages that precede a page load are carried to the next page.
 */

const EMAIL_PLACEHOLDER = "m@example.com";
const EMAIL_INVALID = "Email is invalid";

const signInSchema = z.object({
  email: z.email({ error: EMAIL_INVALID }),
  password: z.string().min(1, { error: "Password is required" }),
});

const forgotPasswordSchema = z.object({
  email: z.email({ error: EMAIL_INVALID }),
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(1, { error: "New password is required" }),
});

const signUpSchema = z.object({
  name: z.string().min(1, { error: "Name is required" }),
  email: z.email({ error: EMAIL_INVALID }),
  password: z.string().min(1, { error: "Password is required" }),
});

function SubmitButton({ submitting, children }: { submitting: boolean; children: string }) {
  return (
    <Button type="submit" className="w-full" disabled={submitting} aria-busy={submitting}>
      {submitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
      {children}
    </Button>
  );
}

/** Drops the cached shell before leaving, as the kit's `onSessionChange` hook did. */
function useSessionChangeNavigation(redirectTo: string) {
  const queryClient = useQueryClient();
  return () => {
    queryClient.removeQueries({ queryKey: crmQueryKeys.shell(), exact: true });
    navigateTo(resolveRedirectTarget(redirectTo));
  };
}

function useStoredNotice() {
  const [notice, setNotice] = useState<AuthNotice | null>(null);
  useEffect(() => {
    const stored = consumeAuthNotice();
    if (stored) setNotice(stored);
  }, []);
  return [notice, setNotice] as const;
}

function leaveForSignIn(notice: AuthNotice) {
  storeAuthNotice(notice);
  navigateTo(authViewHref("sign-in", searchWithoutResetToken()));
}

export function SignInForm({
  redirectTo,
  onEmailVerificationRequired,
}: {
  redirectTo: string;
  onEmailVerificationRequired?: (email: string) => void;
}) {
  const form = useAuthForm(signInSchema, { email: "", password: "" });
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useStoredNotice();
  const completeSignIn = useSessionChangeNavigation(redirectTo);

  return (
    <form
      noValidate
      className="grid w-full gap-6"
      onSubmit={async (event) => {
        const data = form.handleSubmit(event);
        if (!data || submitting) return;
        setSubmitting(true);
        setNotice(null);
        try {
          const oauthQuery = readOAuthQuery();
          const result = await postAuthRequest("sign-in/email", {
            ...data,
            rememberMe: true,
            ...oauthSignInBody(oauthQuery),
          });
          // With an OAuth flow in progress the auth server answers with the client's URL; without
          // one the response is empty and the usual post-sign-in navigation runs.
          const authorizationUrl = authorizationUrlFrom(result);
          if (authorizationUrl) {
            window.location.assign(authorizationUrl);
            return;
          }
          completeSignIn();
        } catch (error) {
          if (
            error instanceof AuthRequestError &&
            error.code === "EMAIL_NOT_VERIFIED" &&
            onEmailVerificationRequired
          ) {
            onEmailVerificationRequired(data.email);
            return;
          }
          form.reset("password");
          setNotice({ variant: "error", message: authErrorText(error) });
          setSubmitting(false);
        }
      }}
    >
      <AuthNoticeMessage notice={notice} />
      <AuthField
        {...form.register("email")}
        label="Email"
        type="email"
        autoComplete="email"
        placeholder={EMAIL_PLACEHOLDER}
        disabled={submitting}
      />
      <AuthField
        {...form.register("password")}
        label="Password"
        type="password"
        autoComplete="current-password"
        placeholder="Password"
        disabled={submitting}
        labelAction={
          <a
            href={authViewHref("forgot-password")}
            className="rounded-sm text-sm hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Forgot your password?
          </a>
        }
      />
      <SubmitButton submitting={submitting}>Login</SubmitButton>
    </form>
  );
}

export function ForgotPasswordForm() {
  const form = useAuthForm(forgotPasswordSchema, { email: "" });
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<AuthNotice | null>(null);

  return (
    <form
      noValidate
      className="grid w-full gap-6"
      onSubmit={async (event) => {
        const data = form.handleSubmit(event);
        if (!data || submitting) return;
        setSubmitting(true);
        setNotice(null);
        try {
          // Relative on purpose: the proxy resolves it against this origin and drops anything
          // that would leave it, so the emailed link always returns here.
          await postAuthRequest("request-password-reset", {
            email: data.email,
            redirectTo: "/login/reset-password",
          });
          leaveForSignIn({
            variant: "success",
            message: "Check your email for the password reset link.",
          });
        } catch (error) {
          setNotice({ variant: "error", message: authErrorText(error) });
          setSubmitting(false);
        }
      }}
    >
      <AuthNoticeMessage notice={notice} />
      <AuthField
        {...form.register("email")}
        label="Email"
        type="email"
        autoComplete="email"
        placeholder={EMAIL_PLACEHOLDER}
        disabled={submitting}
      />
      <SubmitButton submitting={submitting}>Send reset link</SubmitButton>
    </form>
  );
}

function readResetToken() {
  const token = new URLSearchParams(currentSearch()).get("token");
  return token && token !== "INVALID_TOKEN" ? token : null;
}

export function ResetPasswordForm() {
  const form = useAuthForm(resetPasswordSchema, { newPassword: "" });
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<AuthNotice | null>(null);
  const tokenChecked = useRef(false);

  useEffect(() => {
    if (tokenChecked.current) return;
    tokenChecked.current = true;
    if (!readResetToken()) leaveForSignIn({ variant: "error", message: "Invalid token" });
  }, []);

  return (
    <form
      noValidate
      className="grid w-full gap-6"
      onSubmit={async (event) => {
        const data = form.handleSubmit(event);
        if (!data || submitting) return;
        setSubmitting(true);
        setNotice(null);
        try {
          await postAuthRequest("reset-password", {
            newPassword: data.newPassword,
            token: readResetToken(),
          });
          leaveForSignIn({ variant: "success", message: "Password reset successfully" });
        } catch (error) {
          form.reset("newPassword");
          setNotice({ variant: "error", message: authErrorText(error) });
          setSubmitting(false);
        }
      }}
    >
      <AuthNoticeMessage notice={notice} />
      <AuthField
        {...form.register("newPassword")}
        label="New Password"
        type="password"
        autoComplete="new-password"
        placeholder="New Password"
        disabled={submitting}
      />
      <SubmitButton submitting={submitting}>Save new password</SubmitButton>
    </form>
  );
}

export function SignUpForm({ redirectTo }: { redirectTo: string }) {
  const form = useAuthForm(signUpSchema, { name: "", email: "", password: "" });
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<AuthNotice | null>(null);
  const completeSignUp = useSessionChangeNavigation(redirectTo);

  return (
    <form
      noValidate
      className="grid w-full gap-6"
      onSubmit={async (event) => {
        const data = form.handleSubmit(event);
        if (!data || submitting) return;
        setSubmitting(true);
        setNotice(null);
        try {
          // The proxy refuses any address outside @fimmick.com before Neon sees it.
          const result = await postAuthRequest<{ token?: unknown }>("sign-up/email", {
            email: data.email,
            password: data.password,
            name: data.name,
            callbackURL: resolveRedirectTarget(redirectTo),
          });
          if (typeof result.token === "string" && result.token) {
            completeSignUp();
          } else {
            storeAuthNotice({
              variant: "success",
              message: "Check your email for the verification link.",
            });
            navigateTo(authViewHref("sign-in"));
          }
        } catch (error) {
          form.reset("password");
          setNotice({ variant: "error", message: authErrorText(error) });
          setSubmitting(false);
        }
      }}
    >
      <AuthNoticeMessage notice={notice} />
      <AuthField
        {...form.register("name")}
        label="Name"
        autoComplete="name"
        placeholder="Name"
        disabled={submitting}
      />
      <AuthField
        {...form.register("email")}
        label="Email"
        type="email"
        autoComplete="email"
        placeholder={EMAIL_PLACEHOLDER}
        disabled={submitting}
      />
      <AuthField
        {...form.register("password")}
        label="Password"
        type="password"
        autoComplete="new-password"
        placeholder="Password"
        disabled={submitting}
        enablePasswordToggle
      />
      <SubmitButton submitting={submitting}>Create an account</SubmitButton>
    </form>
  );
}
