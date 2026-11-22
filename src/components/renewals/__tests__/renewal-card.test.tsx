// @vitest-environment jsdom

import type { ComponentProps } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RenewalCard } from "../renewal-card";

type RenewalRow = ComponentProps<typeof RenewalCard>["engagement"];

const engagement = {
  id: "engagement-1",
  client_company_name: "Northstar",
  product_name: "Retainer",
  renewal_risk: "high",
  renewal_date: "2026-12-01",
  value: 12000,
  billing_period: "monthly",
  next_action: null,
} as unknown as RenewalRow;

afterEach(cleanup);

describe("RenewalCard", () => {
  it("exposes its selected state as aria-pressed, not only a ring", async () => {
    const onSelect = vi.fn();
    const actor = userEvent.setup();
    const { rerender } = render(
      <RenewalCard engagement={engagement} selected={false} onSelect={onSelect} />,
    );
    const card = screen.getByRole("button", { name: /Northstar/ });
    expect(card.getAttribute("aria-pressed")).toBe("false");

    card.focus();
    await actor.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(1);

    rerender(<RenewalCard engagement={engagement} selected onSelect={onSelect} />);
    expect(screen.getByRole("button", { name: /Northstar/, pressed: true })).toBe(card);
  });
});
