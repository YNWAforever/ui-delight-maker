// @vitest-environment jsdom

import { useState } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QuoteDocumentDraft } from "@/lib/quote-document";
import { QuoteDocumentEditor } from "../quote-document-editor";

afterEach(cleanup);

const section = (title: string) => ({ title, label: "", body: "", visible: true });

function Harness({
  initial,
  onChange,
}: {
  initial: QuoteDocumentDraft;
  onChange?: (value: QuoteDocumentDraft) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <QuoteDocumentEditor
      value={value}
      onChange={(next) => {
        onChange?.(next);
        setValue(next);
      }}
    />
  );
}

const draft: QuoteDocumentDraft = {
  cover_text: "",
  assumptions: "",
  payment_terms: "",
  terms_and_conditions: "",
  document_sections: [section("Scope"), section("Timeline"), section("Terms")],
};

function titleInputs() {
  return screen.getAllByRole("textbox", { name: "Title" }) as HTMLInputElement[];
}

describe("QuoteDocumentEditor section identity", () => {
  it("keeps each section's DOM with its content when one is removed", async () => {
    const actor = userEvent.setup();
    render(<Harness initial={draft} />);
    const [, timeline, terms] = titleInputs();

    await actor.click(screen.getByRole("button", { name: "Remove section 1" }));

    const remaining = titleInputs();
    expect(remaining.map((input) => input.value)).toEqual(["Timeline", "Terms"]);
    // An index key would have reused the first section's input for "Timeline".
    expect(remaining[0]).toBe(timeline);
    expect(remaining[1]).toBe(terms);
  });

  it("moves a section's DOM, and keyboard focus, along with it", async () => {
    const actor = userEvent.setup();
    render(<Harness initial={draft} />);
    const moveUp = screen.getByRole("button", { name: "Move section 3 up" });
    const terms = titleInputs()[2];

    await actor.click(moveUp);

    expect(titleInputs().map((input) => input.value)).toEqual(["Scope", "Terms", "Timeline"]);
    expect(titleInputs()[1]).toBe(terms);
    expect(document.activeElement).toBe(moveUp);
    expect(moveUp.getAttribute("aria-label")).toBe("Move section 2 up");
  });

  it("does not add ids to the persisted section shape", async () => {
    const actor = userEvent.setup();
    const onChange = vi.fn();
    render(<Harness initial={draft} onChange={onChange} />);

    await actor.click(screen.getByRole("button", { name: /Section/ }));

    const sections = onChange.mock.calls.at(-1)?.[0].document_sections as Array<
      Record<string, unknown>
    >;
    expect(sections).toHaveLength(4);
    for (const entry of sections) {
      expect(Object.keys(entry).sort()).toEqual(["body", "label", "title", "visible"]);
    }
    // Labels still pair with their own inputs after the add.
    const inputs = titleInputs();
    expect(new Set(inputs.map((input) => input.id)).size).toBe(4);
  });
});
