import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DataTable, KpiCard, RankBars, ColumnChart, percent, pkr, type Column } from "./lib";

// Step 19: the widget library renders every server value as TEXT. Product,
// customer and city names come from company records and can hold page code
// (book lesson 20.7), so each component is rendered here with such names and
// the output must contain them escaped, never as live HTML.

const XSS = [`<img src=x onerror="alert(1)">`, `<script>alert("x")</script>`, `"><svg onload=alert(1)>`];

/** True when the markup holds a live element or handler from the payloads. */
const live = (html: string) => /<img|<script|<svg onload/i.test(html);

describe("widget library: untrusted names render as text", () => {
  for (const name of XSS) {
    it(`DataTable escapes ${JSON.stringify(name)}`, () => {
      type R = { city: string; revenue: string };
      const columns: Column<R>[] = [
        { key: "city", label: "City" },
        { key: "revenue", label: "Revenue", numeric: true, format: (v) => pkr(v) },
      ];
      const html = renderToStaticMarkup(createElement(DataTable<R>, { caption: "c", columns, rows: [{ city: name, revenue: "10.00" }], rowKey: (r) => r.city }));
      expect(live(html), html).toBe(false);
      expect(html).toContain("&lt;");
    });

    it(`KpiCard escapes ${JSON.stringify(name)}`, () => {
      const html = renderToStaticMarkup(createElement(KpiCard, { label: name, value: name, change: 5, hint: name }));
      expect(live(html), html).toBe(false);
    });

    it(`RankBars and ColumnChart escape ${JSON.stringify(name)}`, () => {
      const bars = renderToStaticMarkup(createElement(RankBars, { rows: [{ label: name, value: 1, display: "x" }], ariaLabel: "r" }));
      const chart = renderToStaticMarkup(createElement(ColumnChart, { points: [{ label: name, value: 1, title: name }], ariaLabel: "c" }));
      expect(live(bars), bars).toBe(false);
      // The chart's own <svg viewBox...> is expected; the payload's elements are
      // not: they appear only escaped, as &lt;... text inside <title> and <text>.
      expect(live(chart), chart).toBe(false);
      expect(chart).toContain("&lt;");
    });
  }

  it("formats money and change for display only", () => {
    expect(pkr("1234.5")).toBe("PKR 1,234.50");
    expect(pkr(null)).toBe("—");
    expect(percent(12.34)).toBe("+12.3%");
    expect(percent(null)).toBe("no earlier data");
  });
});
