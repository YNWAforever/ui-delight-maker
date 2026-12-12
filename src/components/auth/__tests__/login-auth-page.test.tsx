// @vitest-environment jsdom

import { renderToReadableStream } from "react-dom/server";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const formPropsMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/auth/auth-forms", () => ({
  SignInForm: (props: {
    redirectTo: string;
    onEmailVerificationRequired: (email: string) => void;
  }) => {
    formPropsMock({ view: "sign-in", ...props });
    return <div>Auth view: sign-in</div>;
  },
  SignUpForm: (props: { redirectTo: string }) => {
    formPropsMock({ view: "sign-up", ...props });
    return <div>Auth view: sign-up</div>;
  },
  ForgotPasswordForm: () => <div>Auth view: forgot-password</div>,
  ResetPasswordForm: () => <div>Auth view: reset-password</div>,
}));

import { LoginAuthPage } from "../login-auth-page";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

describe("LoginAuthPage", () => {
  it.each(["sign-in", "forgot-password", "reset-password", "sign-up"])(
    "keeps the %s form out of server HTML until event handlers can attach",
    async (authPath) => {
      const stream = await renderToReadableStream(
        <LoginAuthPage authPath={authPath} redirectTo="/invite/test-token/complete" />,
      );
      await stream.allReady;
      const html = await new Response(stream).text();
      expect(html).not.toContain("Auth view:");
      expect(html).toContain("Loading sign-in form");
    },
  );

  it.each(["forgot-password", "reset-password"])(
    "shows the %s recovery view without enabling self signup",
    async (authPath) => {
      render(<LoginAuthPage authPath={authPath} />);

      expect(await screen.findByText(`Auth view: ${authPath}`)).toBeTruthy();
      expect(
        screen.getByText(
          authPath === "forgot-password"
            ? "Enter your email to receive a password reset link."
            : "Set a new password for your invited account.",
        ),
      ).toBeTruthy();
      expect(screen.getByRole("link", { name: "Back to sign in" }).getAttribute("href")).toBe(
        "/login/sign-in",
      );
      expect(screen.queryByText(/already have an account/i)).toBeNull();
    },
  );
  it("does not offer self signup from the normal login route", async () => {
    render(<LoginAuthPage authPath="sign-up" />);
    expect(await screen.findByText("Auth view: sign-in")).toBeTruthy();
    expect(screen.queryByText("Auth view: sign-up")).toBeNull();
    expect(formPropsMock).not.toHaveBeenCalledWith(expect.objectContaining({ view: "sign-up" }));
    expect(screen.queryByRole("link", { name: "Back to sign in" })).toBeNull();
    expect(screen.getByText(/administrator-invited account/i)).toBeTruthy();
  });

  it("forwards an invitation completion redirect to the sign-up form", async () => {
    render(
      <LoginAuthPage
        authPath="sign-up"
        redirectTo="/invite/raw-token/complete"
        title="Join Fimmick ClientOps"
        description="Invitation for person@example.com"
      />,
    );

    expect(await screen.findByText("Auth view: sign-up")).toBeTruthy();
    expect(formPropsMock).toHaveBeenCalledWith({
      view: "sign-up",
      redirectTo: "/invite/raw-token/complete",
    });
    expect(screen.getByRole("link", { name: "Sign In" }).getAttribute("href")).toBe(
      "/login/sign-in",
    );
    expect(screen.getByRole("heading", { name: "Join Fimmick ClientOps" })).toBeTruthy();
    expect(screen.getByText("Invitation for person@example.com")).toBeTruthy();
  });
  it("renders the verify-email form for a signed-in unverified identity", () => {
    render(<LoginAuthPage accessState="unverified" accessEmail="invitee@fimmick.com" />);

    expect(screen.getByRole("heading", { name: /verify your email/i })).toBeTruthy();
    expect(screen.getByText(/neon auth emailed a verification code/i)).toBeTruthy();
    expect(screen.getByText("invitee@fimmick.com")).toBeTruthy();
    expect(screen.getByLabelText(/verification code/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /verify email/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /different account/i })).toBeTruthy();
    expect(screen.queryByText(/Auth view:/)).toBeNull();
    expect(screen.queryByText(/Loading sign-in form/)).toBeNull();
  });

  it("offers code verification when Neon blocks sign-in until email is verified", async () => {
    render(<LoginAuthPage authPath="sign-in" />);
    expect(await screen.findByText("Auth view: sign-in")).toBeTruthy();
    const { onEmailVerificationRequired } = formPropsMock.mock.lastCall?.[0] as {
      onEmailVerificationRequired: (email: string) => void;
    };

    act(() => onEmailVerificationRequired("staff@fimmick.com"));
    expect(screen.getByRole("heading", { name: "Verify your email address" })).toBeTruthy();
    expect(screen.getByText("staff@fimmick.com")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Verification code" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Use a different account" }));
    expect(screen.getByText("Auth view: sign-in")).toBeTruthy();
  });

  it("forwards the original signed query and explains how to restart an expired request", async () => {
    const signed = "client_id=app&state=one%2Btwo&sig=abc%3D";
    window.history.replaceState({}, "", "/login?" + signed);
    const request = vi.fn().mockResolvedValue(new Response(null, { status: 400 }));
    vi.stubGlobal("fetch", request);
    render(<LoginAuthPage accessState="active" />);
    expect(request).toHaveBeenCalledWith(
      "/api/oauth/continue",
      expect.objectContaining({
        body: JSON.stringify({ oauth_query: signed }),
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toMatch(/start.*again/i);
    expect(screen.queryByText("Auth view: sign-in")).toBeNull();
  });

  it("gives the public skip link one focusable main target", () => {
    render(<LoginAuthPage />);
    const main = screen.getByRole("main");
    expect(main.id).toBe("main-content");
    main.focus();
    expect(document.activeElement).toBe(main);
  });
});
