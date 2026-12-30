import type { Status } from "./index.ts";
import { formatUsd } from "./money.ts";
import type { Totals } from "./state.ts";

export type Economics = "SELF-SUSTAINING" | "SUBSIDIZED" | "BURNING CASH" | "UNPROVEN";
export type Badge = Economics | "STOPPED (LATCHED)";

export interface Survival extends Readonly<Totals> {
  /** Sales minus refunds, disputes, compute and overhead. Human subsidy is never added. */
  readonly netOperatingCents: number;
  readonly economics: Economics;
  readonly badge: Badge;
}

export function survival(totals: Readonly<Totals>, stopped: boolean): Survival {
  const keptSales = totals.grossRevenueCents - totals.refundsCents - totals.disputesCents;
  const costs = totals.computeSpendCents + totals.infraOverheadCents;
  const netOperatingCents = keptSales - costs;
  const economics = ((): Economics => {
    if (netOperatingCents >= 0) return keptSales > 0 ? "SELF-SUSTAINING" : "UNPROVEN";
    return netOperatingCents + totals.humanSubsidyCents >= 0 ? "SUBSIDIZED" : "BURNING CASH";
  })();
  return { ...totals, netOperatingCents, economics, badge: stopped ? "STOPPED (LATCHED)" : economics };
}

const EXPLAIN: Readonly<Record<Economics, string>> = {
  "SELF-SUSTAINING": "Yes. Sales cover every recorded cost.",
  SUBSIDIZED: "No. A human is covering the gap.",
  "BURNING CASH": "No. It costs more than it earns.",
  UNPROVEN: "Unknown. No sales kept so far.",
};
const FOOTNOTE = "Uses recorded amounts only. Not checked against a bank.";

function rows({ survival: s }: Status): [string, string][] {
  const minus = (amount: number) => formatUsd(-amount || 0);
  return [
    ["Sales", formatUsd(s.grossRevenueCents)],
    ["Refunds", minus(s.refundsCents)],
    ["Disputes", minus(s.disputesCents)],
    ["Compute", minus(s.computeSpendCents)],
    [s.infraOverheadCents === 0 ? "Overhead (none recorded)" : "Overhead", minus(s.infraOverheadCents)],
  ];
}

const subsidyRow = ({ survival: s }: Status): [string, string] => ["Human subsidy (not counted)", formatUsd(s.humanSubsidyCents)];
const date = (at: string): string => `${at.slice(0, 16).replace("T", " ")} UTC`;
const stopLine = ({ latch }: Status): string | null => (latch.stopped ? `Stopped ${date(latch.stoppedAt)}: ${latch.stoppedReason}` : null);

export function terminalCard(status: Status, paint: (badge: Badge) => string = (badge) => badge): string {
  const row = ([label, value]: [string, string]) => `  ${label.padEnd(30)}${value.padStart(16)}`;
  const rule = `  ${"─".repeat(46)}`;
  const stop = stopLine(status);
  return [
    `  ${status.latch.name}   [ ${paint(status.survival.badge)} ]`,
    ...(stop ? [`  ${stop}`] : []),
    rule,
    ...rows(status).map(row),
    rule,
    row(["Net operating", formatUsd(status.survival.netOperatingCents)]),
    row(subsidyRow(status)),
    "",
    `  Does it pay? ${EXPLAIN[status.survival.economics]}`,
    `  ${FOOTNOTE}`,
  ].join("\n");
}

const markdownText = (text: string): string => text.replace(/[\\`*_{}[\]()<>#+!|~&@:]/g, (character) => `&#${character.codePointAt(0)};`);

export function markdownCard(status: Status): string {
  const stop = stopLine(status);
  return [
    `### ${markdownText(status.latch.name)}: ${status.survival.badge}`,
    "",
    ...(stop ? [markdownText(stop), ""] : []),
    `**Does it pay?** ${EXPLAIN[status.survival.economics]}`,
    "",
    "| | Amount |",
    "| --- | ---: |",
    ...rows(status).map(([label, value]) => `| ${label} | ${value} |`),
    `| **Net operating** | **${formatUsd(status.survival.netOperatingCents)}** |`,
    `| ${subsidyRow(status).join(" | ")} |`,
    "",
    `${FOOTNOTE} As of ${date(status.asOf)}. Made with [BurnLatch](https://burnlatch.kborsystems.com).`,
  ].join("\n");
}

const BADGE_COLOR: Readonly<Record<Badge, string>> = {
  "SELF-SUSTAINING": "#1a7f37",
  SUBSIDIZED: "#8a5a00",
  "BURNING CASH": "#c2410c",
  UNPROVEN: "#57606a",
  "STOPPED (LATCHED)": "#b42318",
};

const xml = (text: string): string => text.replace(/[&<>"']/g, (character) => `&#${character.codePointAt(0)};`);

function clip(text: string, length: number): string {
  const characters = [...text];
  return characters.length > length ? `${characters.slice(0, length - 1).join("")}…` : text;
}

export function svgCard(status: Status): string {
  const { survival: s, latch } = status;
  const stop = stopLine(status);
  const badgeWidth = s.badge.length * 9.4 + 32;
  const text = (x: number, y: number, content: string, style: string) => `<text x="${x}" y="${y}" ${style}>${xml(content)}</text>`;
  const row = ([label, value]: [string, string], y: number, style = 'fill="#3d444d"') =>
    text(36, y, label, `font-size="16" ${style}`) + text(604, y, value, `font-size="16" text-anchor="end" ${style}`);
  const line = (y: number) => `<path d="M36 ${y}H604" stroke="#d1d9e0"/>`;
  const bold = 'font-weight="700" fill="#1f2328"';
  const muted = 'font-size="13" fill="#59636e"';
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="432" viewBox="0 0 640 432" role="img" font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,Helvetica,Arial,sans-serif">`,
    `<title>${xml(`${latch.name}: ${s.badge}, net operating ${formatUsd(s.netOperatingCents)}`)}</title>`,
    `<rect x=".5" y=".5" width="639" height="431" rx="12" fill="#fff" stroke="#d1d9e0"/>`,
    text(36, 52, clip(latch.name, 28), `font-size="22" ${bold}`),
    `<rect x="${604 - badgeWidth}" y="28" width="${badgeWidth}" height="34" rx="6" fill="${BADGE_COLOR[s.badge]}"/>`,
    text(604 - badgeWidth / 2, 50, s.badge, 'font-size="14" font-weight="700" fill="#fff" text-anchor="middle"'),
    text(36, 88, clip(stop ?? "Running inside its owner's limits", 78), 'font-size="14" fill="#59636e"'),
    line(108),
    ...rows(status).map((entry, index) => row(entry, 138 + index * 28)),
    line(268),
    row(["Net operating", formatUsd(s.netOperatingCents)], 298, bold),
    row(subsidyRow(status), 326),
    line(344),
    text(36, 374, `Does it pay? ${EXPLAIN[s.economics]}`, `font-size="16" ${bold}`),
    text(36, 404, FOOTNOTE, muted),
    text(604, 404, "burnlatch.kborsystems.com", `${muted} text-anchor="end"`),
    "</svg>\n",
  ].join("\n");
}
