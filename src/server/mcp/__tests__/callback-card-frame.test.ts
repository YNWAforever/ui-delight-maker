// @vitest-environment jsdom
import { it, expect, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { callbackHTML } from "../callback-card-html";

it("renders only a private result, treats labels as text and refuses a scripted click", () => {
  const host = { postMessage: vi.fn() };
  const view = new EventTarget();
  Object.assign(view, { parent: host });
  const page = new DOMParser().parseFromString(callbackHTML, "text/html");
  const msg = (data: object, source: unknown = host) => {
    const e = new Event("message");
    Object.assign(e, { source, data: { jsonrpc: "2.0", ...data } });
    view.dispatchEvent(e);
  };
  runInNewContext(page.querySelector("script")!.textContent!, {
    window: view,
    document: page,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  });
  expect(host.postMessage.mock.calls[0][0].method).toBe("ui/initialize");
  const footer = page.querySelector("footer")!;
  expect(footer.hidden).toBe(true);
  msg({ id: 1, result: { protocolVersion: "2026-01-26" } });
  const card = {
    mode: "test",
    expires: Date.now() + 600000,
    handle: "private-nonce",
    fields: {
      code: "CB-0123456789",
      campaign: "<b>Summer</b>",
      session: "Session",
      session_date: "2026-12-12",
      title: "Follow up",
      owner: "You",
      priority: "medium",
      due_date: "2026-12-16",
      timezone: "Asia/Hong_Kong",
    },
  };
  const result = { method: "ui/notifications/tool-result", params: { _meta: { callback: card } } };
  msg(result, {});
  msg({ method: "ui/notifications/tool-input", params: { arguments: { callback: card } } });
  expect(footer.hidden).toBe(true);
  msg(result);
  expect(footer.hidden).toBe(false);
  expect(page.querySelector("dl")!.textContent).toContain("<b>Summer</b>");
  expect(page.querySelector("dl b")).toBeNull();
  expect(page.body.textContent).not.toContain(card.handle);
  expect(page.body.textContent).toContain("2026-12-16");
  page.querySelector("button")!.click();
  expect(host.postMessage.mock.calls.some(([m]) => m.method === "tools/call")).toBe(false);
  msg({ method: "ui/notifications/tool-cancelled" });
  expect(footer.hidden).toBe(true);
  msg(result);
  expect(footer.hidden).toBe(true);
});
