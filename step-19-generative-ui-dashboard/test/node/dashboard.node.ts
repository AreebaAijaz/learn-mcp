import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { monthEnd, periodLabel, previousPeriod } from "../../src/dashboard.ts";

// Step 19: the date rules behind get_kpi_summary's comparisons. Pure
// functions, so they run in Node with no database.
describe("dashboard periods", () => {
  it("compares whole months with the same number of months before", () => {
    expect(previousPeriod("2026-03-01", "2026-03-31")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(previousPeriod("2026-01-01", "2026-03-31")).toEqual({ from: "2025-10-01", to: "2025-12-31" });
    expect(previousPeriod("2024-03-01", "2024-03-31")).toEqual({ from: "2024-02-01", to: "2024-02-29" });
  });

  it("compares a run of days with the same number of days before", () => {
    expect(previousPeriod("2026-03-09", "2026-03-15")).toEqual({ from: "2026-03-02", to: "2026-03-08" });
  });

  it("names periods the way a manager would say them", () => {
    expect(periodLabel("2026-03-01", "2026-03-31")).toBe("March 2026");
    expect(periodLabel("2026-04-01", "2026-06-30")).toBe("Q2 2026");
    expect(periodLabel("2026-01-01", "2026-06-30")).toBe("January to June 2026");
    expect(periodLabel("2026-03-09", "2026-03-15")).toBe("2026-03-09 to 2026-03-15");
    expect(monthEnd("2026-02-01")).toBe("2026-02-28");
  });
});

// The library test (widgets/widget-library.node.ts) renders each piece with
// page-code names; this scan makes sure no widget page builds HTML from data.
describe("widget sources", () => {
  it("no widget source builds HTML from data", async () => {
    const files = (await readdir("widgets")).filter((f) => f.endsWith(".tsx"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const src = await readFile(`widgets/${f}`, "utf8");
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML\s*=|\.innerHTML\s*=|insertAdjacentHTML\(|document\.write\(/);
    }
  });

});
