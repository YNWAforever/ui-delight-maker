// @vitest-environment jsdom

import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crmQueryKeys } from "@/lib/query-keys";

const navigateMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/auth/auth-navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/auth-navigation")>()),
  navigateTo: navigateMock,
}));

import { ForgotPasswordForm, ResetPasswordForm, SignInForm, SignUpForm } from "../auth-forms";
import { LoginAuthForm } from "../login-auth-form";

const fetchMock = vi.fn<typeof fetch>();
let queryClient: QueryClient;

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    statusText: init.statusText,
    headers: { "content-type": "application/json" },
  });
}

function renderWithClient(ui: ReactNode) {
  return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

function lastRequest() {
  const [url, init] = fetchMock.mock.calls.at(-1) ?? [];
  return {
    url,
    method: init?.method,
    body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
  };
}

function setUrl(path: string) {
  window.history.replaceState(null, "", path);
}

beforeEach(() => {
  queryClient = new QueryClient();
  fetchMock.mockReset();
  navigateMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  window.sessionStorage.clear();
  setUrl("/login/sign-in");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SignInForm", () => {
  it("labels its fields for autofill and links to password recovery", () => {
    renderWithClient(<SignInForm redirectTo="/" />);
    expect(screen.getByLabelText("Email").getAttribute("autocomplete")).toBe("email");
    expect(screen.getByLabelText("Password").getAttribute("autocomplete")).toBe("current-password");
    expect(screen.getByRole("link", { name: "Forgot your password?" }).getAttribute("href")).toBe(
      "/login/forgot-password",
    );
  });

  it("validates before calling the auth proxy", async () => {
    const user = userEvent.setup();
    renderWithClient(<SignInForm redirectTo="/" />);
    await user.click(screen.getByRole("button", { name: "Login" }));

    expect(screen.getByText("Email is invalid")).toBeTruthy();
    expect(screen.getByText("Password is required")).toBeTruthy();
    expect(screen.getByLabelText("Email").getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(screen.getByLabelText("Email"));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts the credentials, drops the cached shell and continues to the redirect", async () => {
    const user = userEvent.setup();
    queryClient.setQueryData(crmQueryKeys.shell(), { stale: true });
    fetchMock.mockResolvedValue(jsonResponse({ token: "t", user: { id: "u" } }));
    renderWithClient(<SignInForm redirectTo="/" />);

    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.type(screen.getByLabelText("Password"), "secret-pass");
    await user.click(screen.getByRole("button", { name: "Login" }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/"));
    expect(lastRequest()).toEqual({
      url: "/api/auth/sign-in/email",
      method: "POST",
      body: { email: "person@fimmick.com", password: "secret-pass", rememberMe: true },
    });
    expect(queryClient.getQueryData(crmQueryKeys.shell())).toBeUndefined();
  });

  it("honours a same-origin ?redirectTo but never an off-origin one", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => jsonResponse({ token: "t" }));

    setUrl("/login/sign-in?redirectTo=%2Fleads%3Fpage%3D2");
    const first = renderWithClient(<SignInForm redirectTo="/" />);
    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Login" }));
    await waitFor(() => expect(navigateMock).toHaveBeenLastCalledWith("/leads?page=2"));
    first.unmount();

    setUrl("/login/sign-in?redirectTo=https%3A%2F%2Fevil.example%2Fx");
    renderWithClient(<SignInForm redirectTo="/" />);
    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.type(screen.getByLabelText("Password"), "pw");
    await user.click(screen.getByRole("button", { name: "Login" }));
    await waitFor(() => expect(navigateMock).toHaveBeenLastCalledWith("/"));
  });

  it("shows the normalised Neon error, clears the password and stays put", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      jsonResponse(
        { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
        { status: 401, statusText: "Unauthorized" },
      ),
    );
    renderWithClient(<SignInForm redirectTo="/" />);

    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.type(screen.getByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Login" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Invalid email or password");
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("person@fimmick.com");
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("opens verification when Neon requires it during sign-in", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ code: "EMAIL_NOT_VERIFIED" }, { status: 403 }));
    renderWithClient(<LoginAuthForm authPath="sign-in" redirectTo="/" />);

    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.type(screen.getByLabelText("Password"), "test-credential");
    await user.click(screen.getByRole("button", { name: "Login" }));

    expect(await screen.findByRole("heading", { name: "Verify your email address" })).toBeTruthy();
    expect(screen.getByText("person@fimmick.com")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Verification code" })).toBeTruthy();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("falls back to the server message, then to the HTTP status", async () => {
    const user = userEvent.setup();
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ message: "Too many requests" }, { status: 429 }))
      .mockResolvedValueOnce(
        new Response("upstream down", { status: 502, statusText: "Bad Gateway" }),
      )
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    renderWithClient(<SignInForm redirectTo="/" />);
    const email = screen.getByLabelText("Email");
    await user.type(email, "person@fimmick.com");

    for (const expected of [
      "Too many requests",
      "HTTP 502 Bad Gateway",
      "We could not reach the sign-in service. Please try again.",
    ]) {
      await user.type(screen.getByLabelText("Password"), "pw");
      await user.click(screen.getByRole("button", { name: "Login" }));
      expect((await screen.findByRole("alert")).textContent).toBe(expected);
    }
  });

  it("shows a notice carried over from the previous auth page once", async () => {
    window.sessionStorage.setItem(
      "clientops.auth.notice",
      JSON.stringify({ variant: "success", message: "Password reset successfully" }),
    );
    renderWithClient(<SignInForm redirectTo="/" />);
    expect((await screen.findByRole("status")).textContent).toBe("Password reset successfully");
    expect(window.sessionStorage.getItem("clientops.auth.notice")).toBeNull();
  });
});

describe("ForgotPasswordForm", () => {
  it("requests a reset that returns to this origin's reset view", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ status: true }));
    setUrl("/login/forgot-password");
    renderWithClient(<ForgotPasswordForm />);

    expect(screen.getByLabelText("Email").getAttribute("autocomplete")).toBe("email");
    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    await user.click(screen.getByRole("button", { name: "Send reset link" }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/login/sign-in"));
    expect(lastRequest()).toEqual({
      url: "/api/auth/request-password-reset",
      method: "POST",
      body: { email: "person@fimmick.com", redirectTo: "/login/reset-password" },
    });
    expect(JSON.parse(window.sessionStorage.getItem("clientops.auth.notice") ?? "null")).toEqual({
      variant: "success",
      message: "Check your email for the password reset link.",
    });
  });

  it("rejects an invalid address without a request and shows server errors inline", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ message: "Slow down" }, { status: 429 }));
    renderWithClient(<ForgotPasswordForm />);

    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect(screen.getByText("Email is invalid")).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Email"), "person@fimmick.com");
    expect(screen.queryByText("Email is invalid")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Send reset link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Slow down");
    expect(navigateMock).not.toHaveBeenCalled();
  });
});

describe("ResetPasswordForm", () => {
  it("sends the emailed token with the new password and returns to sign in without it", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ status: true }));
    setUrl("/login/reset-password?token=abc123");
    renderWithClient(<ResetPasswordForm />);

    const field = screen.getByLabelText("New Password");
    expect(field.getAttribute("autocomplete")).toBe("new-password");
    await user.type(field, "n3w-password");
    await user.click(screen.getByRole("button", { name: "Save new password" }));

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/login/sign-in"));
    expect(lastRequest()).toEqual({
      url: "/api/auth/reset-password",
      method: "POST",
      body: { newPassword: "n3w-password", token: "abc123" },
    });
  });

  it.each(["/login/reset-password", "/login/reset-password?token=INVALID_TOKEN"])(
    "sends %s back to sign in with an invalid-token notice",
    async (url) => {
      setUrl(url);
      renderWithClient(<ResetPasswordForm />);
      await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/login/sign-in"));
      expect(JSON.parse(window.sessionStorage.getItem("clientops.auth.notice") ?? "null")).toEqual({
        variant: "error",
        message: "Invalid token",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("clears the field and explains a rejected token", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      jsonResponse({ code: "INVALID_TOKEN", message: "invalid token" }, { status: 400 }),
    );
    setUrl("/login/reset-password?token=spent");
    renderWithClient(<ResetPasswordForm />);

    await user.click(screen.getByRole("button", { name: "Save new password" }));
    expect(screen.getByText("New password is required")).toBeTruthy();
    await user.type(screen.getByLabelText("New Password"), "n3w-password");
    await user.click(screen.getByRole("button", { name: "Save new password" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Invalid or expired session token");
    expect((screen.getByLabelText("New Password") as HTMLInputElement).value).toBe("");
  });
});

describe("SignUpForm", () => {
  const redirectTo = "/invite/raw-token/complete";

  async function fillAndSubmit(user: ReturnType<typeof userEvent.setup>, email: string) {
    await user.type(screen.getByLabelText("Name"), "Pat Person");
    await user.type(screen.getByLabelText("Email"), email);
    await user.type(screen.getByLabelText("Password"), "s3cret-pass");
    await user.click(screen.getByRole("button", { name: "Create an account" }));
  }

  it("creates the account with the invitation completion as callback and continues there", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ token: "session", user: { id: "u" } }));
    setUrl("/invite/raw-token");
    renderWithClient(<SignUpForm redirectTo={redirectTo} />);

    expect(screen.getByLabelText("Name").getAttribute("autocomplete")).toBe("name");
    expect(screen.getByLabelText("Password").getAttribute("autocomplete")).toBe("new-password");
    await fillAndSubmit(user, "pat@fimmick.com");

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith(redirectTo));
    expect(lastRequest()).toEqual({
      url: "/api/auth/sign-up/email",
      method: "POST",
      body: {
        email: "pat@fimmick.com",
        password: "s3cret-pass",
        name: "Pat Person",
        callbackURL: redirectTo,
      },
    });
  });

  it("sends the user to sign in to verify when no session is returned", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(jsonResponse({ token: null, user: { id: "u" } }));
    setUrl("/invite/raw-token");
    renderWithClient(<SignUpForm redirectTo={redirectTo} />);
    await fillAndSubmit(user, "pat@fimmick.com");

    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/login/sign-in"));
    expect(JSON.parse(window.sessionStorage.getItem("clientops.auth.notice") ?? "null")).toEqual({
      variant: "success",
      message: "Check your email for the verification link.",
    });
  });

  it("shows the proxy's domain refusal and clears the password", async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      jsonResponse(
        { message: "Sign up is only available for @fimmick.com email addresses." },
        { status: 403, statusText: "Forbidden" },
      ),
    );
    renderWithClient(<SignUpForm redirectTo={redirectTo} />);
    await fillAndSubmit(user, "pat@example.com");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Sign up is only available for @fimmick.com email addresses.",
    );
    expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("requires a name and offers a labelled password visibility toggle", async () => {
    const user = userEvent.setup();
    renderWithClient(<SignUpForm redirectTo={redirectTo} />);
    await user.click(screen.getByRole("button", { name: "Create an account" }));
    expect(screen.getByText("Name is required")).toBeTruthy();

    const password = screen.getByLabelText("Password");
    await user.type(password, "visible");
    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(password.getAttribute("type")).toBe("text");
    expect(screen.getByRole("button", { name: "Hide password" })).toBeTruthy();
  });
});

describe("LoginAuthForm", () => {
  it.each([
    ["sign-in", "/", "Sign In"],
    ["forgot-password", "/", "Forgot Password"],
    ["reset-password", "/", "Reset Password"],
    ["sign-up", "/", "Sign In"],
    ["anything-else", "/", "Sign In"],
    ["sign-up", "/invite/tok/complete", "Sign Up"],
  ])("renders %s (redirect %s) as the %s view", (authPath, redirectTo, title) => {
    setUrl("/login/reset-password?token=t");
    renderWithClient(<LoginAuthForm authPath={authPath} redirectTo={redirectTo} />);
    expect(screen.getByRole("heading", { level: 2, name: title })).toBeTruthy();
  });
});
