// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { callbackHTML } from "../callback-card-html";
import { TextDecoder } from "node:util";

function frame(privateFrame = "") {
  const host = { postMessage: vi.fn() };
  const view = new EventTarget();
  Object.assign(view, { parent: host });
  const page = new DOMParser().parseFromString(
    callbackHTML.replace(
      'name="callback-frame" content=""',
      'name="callback-frame" content="' + privateFrame + '"',
    ),
    "text/html",
  );
  const msg = (data: object, source: unknown = host) => {
    const e = new Event("message");
    Object.assign(e, { source, data: { jsonrpc: "2.0", ...data } });
    view.dispatchEvent(e);
  };
  const capture = vi.spyOn(page.querySelector("button")!, "addEventListener");
  const clock = { now: Date.now() };
  class TestClock extends Date {
    static now() {
      return clock.now;
    }
  }
  runInNewContext(page.querySelector("script")!.textContent!, {
    window: view,
    document: page,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    Date: TestClock,
    atob,
    TextDecoder,
  });
  const init = host.postMessage.mock.calls[0][0];
  const ready = () =>
    msg({
      id: init.id,
      result: { protocolVersion: "2026-01-26", hostCapabilities: { serverTools: {} } },
    });
  const footer = page.querySelector("footer")!;
  const fields = {
    code: "CB-0123456789",
    campaign: "<b>Summer</b>",
    session: "Session",
    session_date: "2026-12-12",
    title: "Follow up",
    owner: "You",
    priority: "medium",
    due_date: "2026-12-16",
    timezone: "Asia/Hong_Kong",
  };
  const nonce = "ab".repeat(12),
    expires = clock.now + 600000;
  const payload = Buffer.from(
    JSON.stringify({ mode: "test", fields, nonce, expires, due_date: fields.due_date }),
  ).toString("base64url");
  const handle = payload + "." + "a".repeat(64);
  const result = {
    method: "ui/notifications/tool-result",
    params: { _meta: { callback: { mode: "test", expires, handle, fields } } },
  };
  const press = () => {
    // The test runs the registered event handler in an isolated document with a fake host only.
    const handler = capture.mock.calls.find(([name]) => name === "click")?.[1] as EventListener;
    handler({ isTrusted: true } as Event);
    return host.postMessage.mock.calls.find(([m]) => m.method === "tools/call")?.[0];
  };
  const reply = (id: string, review: string) =>
    msg({
      id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ status: "tested", saved: false }) }],
        _meta: { review },
      },
    });
  return { page, init, host, ready, footer, msg, clock, nonce, handle, result, press, reply };
}
it("renders only a private result, treats labels as text and refuses a scripted click", () => {
  const { page, init, host, ready, footer, msg, result, handle } = frame();
  expect(init.method).toBe("ui/initialize");
  expect(footer.hidden).toBe(true);
  ready();
  msg(result, {});
  msg({ method: "ui/notifications/tool-input", params: { arguments: result.params._meta } });
  expect(footer.hidden).toBe(true);
  msg(result);
  expect(footer.hidden).toBe(false);
  expect(page.querySelector("dl")!.textContent).toContain("<b>Summer</b>");
  expect(page.querySelector("dl b")).toBeNull();
  expect(page.body.textContent).not.toContain(handle);
  page.querySelector("button")!.click();
  expect(host.postMessage.mock.calls.some(([m]) => m.method === "tools/call")).toBe(false);
  msg({ method: "ui/notifications/tool-cancelled" });
  msg(result);
  expect(footer.hidden).toBe(true);
});
it("requires a host that negotiated server tools", () => {
  const f = frame();
  f.msg({ id: f.init.id, result: {} });
  f.msg(f.result);
  expect(f.footer.hidden).toBe(true);
});
it("cannot substitute a different due date in the visible preview", () => {
  const f = frame();
  f.ready();
  f.result.params._meta.callback.fields.due_date = "2030-10-12";
  f.msg(f.result);
  expect(f.page.body.textContent).not.toContain("2030-10-12");
});
it.each(["late", "different", "matching"])(
  "binds a %s response to a single active review",
  (kind) => {
    const f = frame();
    f.ready();
    f.msg(f.result);
    const request = f.press();
    expect(request).toBeDefined();
    if (kind === "late") f.clock.now += 610000;
    f.reply(request.id, kind === "different" ? "wrong" : f.nonce);
    expect(f.page.getElementById("state")?.textContent?.includes("Test confirmed")).toBe(
      kind === "matching",
    );
  },
);
it("passes the private frame proof only through the actual review button", () => {
  const proof = "1".repeat(13) + "." + "f".repeat(32) + "." + "e".repeat(64);
  const f = frame(proof);
  f.ready();
  f.msg(f.result);
  expect(f.page.body.textContent).not.toContain(proof);
  expect(JSON.stringify(f.host.postMessage.mock.calls)).not.toContain(proof);
  expect(f.press().params.arguments.frame).toBe(proof);
});
