import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "../../styles.css"), "utf8");

function fontStack(selector: string, token: string): string[] {
  const start = css.indexOf(`${selector} {`);
  if (start === -1) throw new Error(`Missing font scope ${selector}`);
  const block = css.slice(start, css.indexOf("}", start));
  const declaration = block.match(new RegExp(`${token}:\\s*([^;]+);`));
  if (!declaration) throw new Error(`Missing ${token} in ${selector}`);
  return declaration[1].split(",").map((family) => family.trim().replace(/^"|"$/g, ""));
}

describe("typeface", () => {
  it("keeps the public and print typeface outside the authenticated theme", () => {
    expect(css).not.toContain("@neondatabase/auth-ui");
    expect(fontStack(":root", "--document-font-sans")[0]).toBe("Plus Jakarta Sans");
    expect(fontStack(":root", "--app-font-sans")).toEqual(["var(--document-font-sans)"]);
  });

  it("uses Roboto and Traditional Chinese fallbacks for the authenticated shell and portals", () => {
    const stack = fontStack("body:has([data-clientops-shell])", "--app-font-sans");
    expect(stack[0]).toBe("ClientOps Roboto");
    const system = stack.indexOf("system-ui");
    for (const face of ["Noto Sans TC", "PingFang HK", "Noto Sans HK", "Microsoft JhengHei"]) {
      expect(stack.indexOf(face)).toBeGreaterThan(0);
      expect(stack.indexOf(face)).toBeLessThan(system);
    }
  });

  it("shares the workspace font between body inheritance and Tailwind utilities", () => {
    expect(fontStack("@theme inline", "--font-sans")).toEqual(["var(--app-font-sans)"]);
    expect(css).toContain("font-family: var(--app-font-sans)");
  });
});
