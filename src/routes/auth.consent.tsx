import { useEffect, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";

/**
 * Consent page for the OAuth provider.
 *
 * The authorization server redirects here with the signed request in the query string. That query
 * is opaque to this page: it is forwarded back verbatim as `oauth_query`, and only the display
 * fields (`client_id`, `scope`, `redirect_uri`) are read to explain what is being approved.
 */
export const Route = createFileRoute("/auth/consent")({
  component: ConsentPage,
});

type DecisionState = "idle" | "submitting" | "error";

function ConsentPage() {
  const [query, setQuery] = useState("");
  const [state, setState] = useState<DecisionState>("idle");
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    setQuery(window.location.search.replace(/^\?/, ""));
  }, []);

  const details = useMemo(() => {
    if (!query)
      return { callback: false, clientId: null, scopes: [] as string[], redirectHost: null };
    const params = new URLSearchParams(query);
    const redirect = params.get("redirect_uri");
    let redirectHost: string | null = null;
    if (redirect) {
      try {
        redirectHost = new URL(redirect).host;
      } catch {
        redirectHost = null;
      }
    }
    return {
      callback: params
        .getAll("resource")
        .includes("https://clientops-uat-20260930.vercel.app/api/mcp-callbacks"),
      clientId: params.get("client_id"),
      scopes: (params.get("scope") ?? "").split(/\s+/).filter(Boolean),
      redirectHost,
    };
  }, [query]);

  async function decide(accept: boolean) {
    if (!query || state === "submitting") return;
    setState("submitting");
    setMessage(null);
    try {
      const response = await fetch("/api/oauth/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accept, oauth_query: query }),
      });
      const payload = (await response.json().catch(() => null)) as {
        url?: string;
        error?: string;
      } | null;
      if (!response.ok || !payload?.url) {
        setState("error");
        setMessage(payload?.error ?? "The authorization request could not be completed.");
        return;
      }
      window.location.assign(payload.url);
    } catch {
      setState("error");
      setMessage("The sign-in service is unreachable. Try again.");
    }
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-background px-4 py-12"
    >
      <section className="w-full max-w-md rounded-md border bg-card p-6">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-md bg-primary/10 text-primary">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-lg font-semibold">Authorize this app</h1>
            <p className="text-sm text-muted-foreground">
              An application is requesting access to your ClientOps workspace.
            </p>
          </div>
        </div>

        <dl className="mt-6 space-y-3 text-sm">
          <div>
            <dt className="text-muted-foreground">Application</dt>
            <dd className="mt-1 break-all font-medium">{details.clientId ?? "Unknown"}</dd>
          </div>
          {details.redirectHost && (
            <div>
              <dt className="text-muted-foreground">Returns to</dt>
              <dd className="mt-1 font-medium">{details.redirectHost}</dd>
            </div>
          )}
          <div>
            <dt className="text-muted-foreground">Access</dt>
            <dd className="mt-1">
              {details.scopes.length > 0 ? details.scopes.join(", ") : "Your workspace, read-only"}
            </dd>
          </div>
        </dl>

        <p className="mt-4 text-sm text-muted-foreground">
          {details.callback
            ? "Allow the separate Grok callback connection to list your eligible consultation requests and create one internal task assigned to you each time you click Confirm on a verified review card. This does not grant permission to contact clients, approve quotes or edit other records."
            : "It will be able to read what you can read. It cannot approve anything or change records."}
        </p>

        {!query && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            This page needs an authorization request. Start again from the app you want to connect.
          </p>
        )}
        {message && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {message}
          </p>
        )}

        <div className="mt-6 flex flex-col gap-2">
          <Button onClick={() => void decide(true)} disabled={!query || state === "submitting"}>
            {state === "submitting"
              ? "Authorizing…"
              : details.callback
                ? "Allow my confirmed callbacks"
                : "Allow access"}
          </Button>
          <Button
            variant="outline"
            onClick={() => void decide(false)}
            disabled={!query || state === "submitting"}
          >
            Deny
          </Button>
          <Link
            to="/login"
            className="mt-2 text-center text-sm text-muted-foreground underline-offset-4 hover:underline"
          >
            Sign in with a different account
          </Link>
        </div>
      </section>
    </main>
  );
}
