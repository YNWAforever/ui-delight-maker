import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { VerifyEmailForm } from "@/components/auth/workspace-access-state";
import { postAuthJson } from "@/lib/auth/auth-request";
import { isStaffSignupEmail, STAFF_SIGNUP_DOMAIN } from "@/lib/auth/staff-email";

type ActivationState = "loading" | "anonymous" | "verify" | "signed_in" | "different_account";
type InvitationAuthResponse = { code?: string; user?: { email: string; emailVerified: boolean } };

async function readAuthResponse(response: Response): Promise<InvitationAuthResponse | null> {
  return response.json().catch(() => null);
}

export function InviteActivationForm({
  email,
  onActivate,
}: {
  email: string;
  onActivate: () => Promise<void>;
}) {
  const canRegister = isStaffSignupEmail(email);
  const [mode, setMode] = useState<"sign-up" | "sign-in">(canRegister ? "sign-up" : "sign-in");
  const [state, setState] = useState<ActivationState>("loading");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    async function loadSession() {
      try {
        const response = await fetch("/api/auth/get-session", {
          credentials: "include",
          cache: "no-store",
        });
        const data = response.ok ? await readAuthResponse(response) : null;
        if (cancelled) return;
        if (!data?.user) setState("anonymous");
        else if (data.user.email.trim().toLowerCase() !== email.trim().toLowerCase())
          setState("different_account");
        else setState(data.user.emailVerified ? "signed_in" : "verify");
      } catch {
        if (!cancelled) setState("anonymous");
      }
    }
    void loadSession();
    return () => {
      cancelled = true;
    };
  }, [email]);

  async function activate() {
    setState("signed_in");
    setBusy(true);
    setError(null);
    try {
      await onActivate();
    } catch {
      setError(
        "We could not activate this invitation. Sign in again with the invited email or ask your administrator for a new link.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || state !== "anonymous") return;
    setError(null);
    setBusy(true);
    try {
      if (mode === "sign-up" && canRegister) {
        const response = await postAuthJson("/api/auth/sign-up/email", {
          email,
          password,
          name: name.trim(),
        });
        if (!response.ok) {
          setError("We could not create the account. If you already have one, sign in below.");
          return;
        }
        setPassword("");
        setState("verify");
      } else {
        const response = await postAuthJson("/api/auth/sign-in/email", { email, password });
        const data = await readAuthResponse(response);
        if (!response.ok && data?.code !== "EMAIL_NOT_VERIFIED") {
          setError("Sign-in failed. Check your password or choose Create account.");
          return;
        }
        setPassword("");
        if (data?.user?.emailVerified) await activate();
        else setState("verify");
      }
    } catch {
      setError("We could not reach the sign-in service. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const response = await postAuthJson("/api/auth/sign-out", {});
      if (!response.ok) throw new Error("Sign-out failed");
      setState("anonymous");
    } catch {
      setError("Sign-out failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (state === "loading")
    return (
      <p role="status" className="text-sm text-muted-foreground">
        Checking sign-in…
      </p>
    );
  if (state === "signed_in")
    return (
      <div className="space-y-3">
        <Button className="w-full" disabled={busy} onClick={() => void activate()}>
          {busy ? "Activating…" : "Activate workspace access"}
        </Button>
        {error && (
          <>
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
            <Button
              variant="link"
              type="button"
              className="px-0"
              onClick={() => {
                setError(null);
                setMode("sign-in");
                setState("anonymous");
              }}
            >
              Back to sign in
            </Button>
          </>
        )}
      </div>
    );
  if (state === "verify") {
    return (
      <section aria-labelledby="invite-verify-email">
        <h2 id="invite-verify-email" className="text-base font-semibold">
          Verify your email address
        </h2>
        <VerifyEmailForm email={email} onVerified={() => void activate()} />
        <Button
          type="button"
          variant="link"
          className="mt-2 px-0"
          onClick={() => {
            setMode("sign-in");
            setState("anonymous");
          }}
        >
          Back to sign in
        </Button>
      </section>
    );
  }
  if (state === "different_account") {
    return (
      <div className="space-y-3">
        <p className="text-sm">Sign out of your current account to continue with {email}.</p>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <Button disabled={busy} onClick={() => void signOut()}>
          Sign out
        </Button>
      </div>
    );
  }

  const registering = mode === "sign-up";
  return (
    <form className="space-y-4" onSubmit={(event) => void submit(event)}>
      {!canRegister && (
        <p className="text-sm text-muted-foreground">
          New accounts require an @{STAFF_SIGNUP_DOMAIN} email address. You can use this invitation
          with an existing account for {email}.
        </p>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="invite-email">Email address</Label>
        <Input id="invite-email" type="email" autoComplete="username" value={email} readOnly />
      </div>
      {registering && (
        <div className="space-y-1.5">
          <Label htmlFor="invite-name">Name</Label>
          <Input
            id="invite-name"
            autoComplete="name"
            value={name}
            required
            maxLength={100}
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      )}
      <div className="space-y-1.5">
        <Label htmlFor="invite-password">Password</Label>
        <Input
          id="invite-password"
          type="password"
          autoComplete={registering ? "new-password" : "current-password"}
          value={password}
          required
          minLength={registering ? 8 : undefined}
          disabled={busy}
          onChange={(event) => setPassword(event.target.value)}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" className="w-full" disabled={busy || (registering && !name.trim())}>
        {busy ? "Please wait…" : registering ? "Create account" : "Sign in and continue"}
      </Button>
      {canRegister && (
        <Button
          type="button"
          variant="link"
          className="h-auto w-full"
          disabled={busy}
          onClick={() => {
            setMode(registering ? "sign-in" : "sign-up");
            setPassword("");
            setError(null);
          }}
        >
          {registering ? "Already have an account? Sign in" : "Create account"}
        </Button>
      )}
    </form>
  );
}
