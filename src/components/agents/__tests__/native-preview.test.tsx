// @vitest-environment jsdom
import { it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { useNativePreview } from "../native-preview";
function Harness() {
  const { present, dialog } = useNativePreview();
  return (
    <>
      <button
        onClick={() =>
          present({
            title: "Quote outline",
            subject: "Sample lead",
            lines: ["Confirm scope"],
            href: "/quotes/new?leadId=demo",
          })
        }
      >
        Preview
      </button>
      {dialog}
    </>
  );
}
it("opens a reviewable outline and only links to the existing quote editor", async () => {
  render(<Harness />);
  fireEvent.click(screen.getByText("Preview"));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(screen.getByText("Confirm scope")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Open quote editor" }).getAttribute("href")).toBe(
    "/quotes/new?leadId=demo",
  );
  expect(screen.queryByRole("button", { name: /send|issue|approve/i })).toBeNull();
});
