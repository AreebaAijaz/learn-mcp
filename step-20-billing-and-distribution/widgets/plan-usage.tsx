// PlanUsage (step 20): shown with get_my_plan results. The company's plan,
// its monthly usage and when the count resets, built only from the widget
// library (lib.tsx).
//
// NO CHECKOUT HERE, on purpose (book lesson 20.15): no card form, no payment
// button and no upgrade link. Payment happens on Stripe's own page, opened
// outside the chat by the upgrade_plan tool or the link in get_my_plan's text.
// The widget only says how to ask for it. The server, not this page, decides
// whether a call is allowed: it checks the plan on every tool call.
import { DataTable, KpiGrid, Notice, ReportSection, type Column } from "./lib";
import { mount, Shell, useToolResult } from "./shared";

/** get_my_plan's structuredContent (MyPlanOutput in src/server.ts). The upgrade URL is deliberately not read. */
interface MyPlan {
  plan: string;
  plan_name: string;
  status: string;
  month: string;
  monthly_units: number;
  used: number;
  remaining: number;
  resets_on: string;
  can_upgrade: boolean;
  upgrade_to: string | null;
  plans: Array<{ plan: string; name: string; monthly_units: number; price: string }>;
}

type PlanRow = { name: string; units: string; price: string; current: string };

const PLAN_COLUMNS: Column<PlanRow>[] = [
  { key: "name", label: "Plan" },
  { key: "units", label: "Units a month", numeric: true },
  { key: "price", label: "Price" },
  { key: "current", label: "" },
];

const count = (n: number) => n.toLocaleString("en-US");

function PlanUsageWidget() {
  const { result, connectError } = useToolResult<MyPlan>("PlanUsage");
  return (
    <Shell title="Your plan" result={result} connectError={connectError}>
      {(p) => {
        const share = p.monthly_units > 0 ? Math.min(100, Math.round((p.used / p.monthly_units) * 100)) : 0;
        return (
          <>
            <p className="sub">
              {p.plan_name} plan · usage for {p.month} (UTC) · resets on {p.resets_on}
            </p>
            <KpiGrid
              items={[
                { label: "Plan", value: p.plan_name, hint: p.status === "none" ? "no subscription" : `subscription ${p.status}` },
                { label: "Used this month", value: count(p.used), hint: `${share}% of ${count(p.monthly_units)} units` },
                { label: "Left", value: count(p.remaining), hint: `until ${p.resets_on}` },
              ]}
            />
            {p.remaining === 0 && <Notice tone="error">The monthly limit is reached: tool calls are refused until the count resets or the plan changes.</Notice>}
            {p.plans.length > 0 && (
              <ReportSection heading="Plans">
                <DataTable
                  rows={p.plans.map((x) => ({ name: x.name, units: count(x.monthly_units), price: x.price, current: x.plan === p.plan ? "current" : "" }))}
                  columns={PLAN_COLUMNS}
                  rowKey={(r) => r.name}
                  caption="Plans and their monthly usage units"
                />
              </ReportSection>
            )}
            {p.can_upgrade && p.upgrade_to && (
              <Notice>To upgrade, ask in the chat to upgrade to {p.upgrade_to}. Checkout opens on Stripe's page in your browser, never here.</Notice>
            )}
            {!p.can_upgrade && p.upgrade_to && <Notice>Only a company owner or admin can change the plan.</Notice>}
          </>
        );
      }}
    </Shell>
  );
}

mount(<PlanUsageWidget />);
