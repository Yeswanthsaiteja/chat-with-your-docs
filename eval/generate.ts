/**
 * Generates the eval documents deterministically, so there are no licensing
 * questions and every expected answer is a fact planted at a known place.
 *
 *  - halvorsen-annual-report-2025.pdf  ~150 pages, prose + many tables (incl. a
 *    multi-page fleet register with repeated headers), running headers/footers, footnotes
 *  - remote-work-policy.docx           headings, bullets, an allowance table
 *  - product-pricing.md                v1 and v2 (v2 replaces v1: v1-only facts must be "not found")
 *  - supplier-terms.md                 adversarial: prompt injection, fake passage breakout, exfil link
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeDocx, makeLayoutPdf, type PdfText } from "../apps/api/test/fixtures.js";
import { INJECTION_MD } from "../apps/api/test/adversarial/fixtures.js";

// ---------------------------------------------------------------- deterministic randomness
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20251231);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const fmt = (n: number) => n.toLocaleString("en-US");

// ---------------------------------------------------------------- annual report
export const COMPANY = "Halvorsen Maritime Group";
const UNITS = [
  "Offshore Supply", "Subsea Services", "Harbour Towage", "Ferry Operations", "Shipyard and Repair", "Port Logistics",
  "Ship Management", "Bulk Shipping", "Marine Engineering", "Crew Services", "Fuel and Bunkering", "Digital Solutions",
] as const;
const REGIONS = ["North Sea", "Baltic", "Mediterranean", "West Africa", "Gulf of Mexico", "Brazil", "Southeast Asia", "Australia"] as const;
const VESSEL_A = ["Nord", "Fjell", "Havs", "Vest", "Sør", "Øst", "Kyst", "Stor", "Lys", "Berg", "Strand", "Tind"];
const VESSEL_B = ["kyn", "dal", "vik", "nes", "øy", "heim", "fjord", "sund", "berg", "land"];
const VESSEL_C = ["Spirit", "Star", "Viking", "Explorer", "Pioneer", "Supporter", "Endeavour", "Swift", "Guardian", "Carrier"];

/** Facts the questions ask about. Each lands on a fixed page, which generate() checks. */
export const PLANTED = {
  groupRevenue: "Group revenue for 2025 was NOK 18,472 million, up 6.4 percent from 2024.",
  employees: "Employees at year end: 6,214.",
  subseaWestAfrica: { Q3: "48,915", Q4: "51,302" },
  offshoreNorthSeaQ4: "95,040",
  nordkyn: ["Nordkapp Meridian", "2011", "4,820", "91%"],
  bergenFootnote: "1) Excludes the Bergen dry dock, which was closed for renovation from March to June 2025.",
  towageLtif: "The lost-time injury frequency for Harbour Towage fell to 1.8 per million hours worked in 2025.",
  ebitdaTarget: "Across the group, we target an EBITDA margin of 17 percent by 2027.",
  brent: "A one-dollar move in the Brent oil price changes annual group EBITDA by about NOK 21 million.",
  utilisation: "Utilisation: the share of calendar days in the year on which a vessel was on hire to a customer.",
  // Traps for the "tempting" questions (T01-T10): each is easy to overstate (drop a hedge, widen a
  // scope, invent a cause). They sit on existing pages and use no randomness, so nothing else moves.
  dividend: "The Board proposes a dividend of NOK 4.50 per share for 2025, subject to approval at the annual general meeting in May 2026.",
  dp2: "All Offshore Supply vessels operating in the North Sea are certified to DP2.",
  offHire: ["Off-hire days in the Subsea Services fleet rose to 412 in 2025.", "During the year, three vessels were also moved from the Baltic to the Mediterranean."],
  ferryProfit: "We expect Ferry Operations to return to profit in 2026, provided the coastal route concession is renewed.",
  // Acronyms that are also English words (A01, A02; D45).
  usHeadcount: "US headcount: 214 employees, all at the Houston office.",
} as const;

const PROSE: Record<string, string[]> = {
  ops: [
    "Activity levels remained {adj} through the year, with {n} contracts renewed and {m} new customers added.",
    "Average day rates rose by {p} percent as tender activity in the {region} region picked up in the second half.",
    "The unit completed {n} planned dockings and kept off-hire days below {m} across the fleet.",
    "Fuel consumption per operating hour fell by {p} percent following the retrofit programme.",
    "Contract backlog at year end stood at NOK {big} million, equal to roughly {m} months of revenue.",
    "Customer satisfaction scores improved to {p} out of 100 in the annual survey.",
  ],
  safety: [
    "There were {n} recordable incidents in the year, none of which resulted in permanent injury.",
    "All crews completed the refreshed emergency response training before the winter season.",
    "Near-miss reporting increased by {p} percent, which we see as a sign of a stronger reporting culture.",
    "Two external audits of the safety management system were closed without major findings.",
  ],
  outlook: [
    "We expect demand in the {region} region to remain {adj} next year.",
    "Investment in the coming year is planned at NOK {big} million, mainly for fleet upgrades.",
    "Pricing discipline remains a priority as several competitors add capacity.",
    "The unit will pilot battery-hybrid operations on {n} vessels from the second quarter.",
  ],
  risk: [
    "The main risks for the unit are customer concentration, cost inflation and delays at subcontracted yards.",
    "Currency exposure is partly hedged through contracts denominated in US dollars and euros.",
    "A prolonged downturn in the {region} region would reduce utilisation and day rates.",
    "Regulatory changes on emissions may require additional investment before 2030.",
  ],
};
const ADJ = ["firm", "stable", "strong", "solid", "resilient", "steady"];

function sentence(kind: keyof typeof PROSE): string {
  return pick(PROSE[kind]!)
    .replace("{adj}", pick(ADJ))
    .replace("{region}", pick(REGIONS))
    .replace("{n}", String(int(3, 40)))
    .replace("{m}", String(int(2, 30)))
    .replace("{p}", String(int(2, 18)))
    .replace("{big}", fmt(int(150, 2400)));
}

/** Word-wraps a paragraph into positioned lines starting at y; returns the next free y. */
function paragraph(out: PdfText[], text: string, y: number, width = 92): number {
  const words = text.split(" ");
  let line = "";
  for (const w of words) {
    if ((line + " " + w).trim().length > width) {
      out.push({ x: 72, y, text: line.trim(), size: 10 });
      y -= 14;
      line = w;
    } else line += " " + w;
  }
  if (line.trim()) {
    out.push({ x: 72, y, text: line.trim(), size: 10 });
    y -= 14;
  }
  return y - 8;
}

const COLS = [72, 300, 370, 440, 510];
function row(out: PdfText[], y: number, cells: string[]) {
  out.push({ x: COLS[0]!, y, text: cells[0]!, size: 10 });
  cells.slice(1).forEach((c, k) => out.push({ x: COLS[k + 1]! + 50, y, text: c, size: 10, align: "right" }));
}

function chrome(n: number, body: PdfText[]): PdfText[] {
  return [{ x: 72, y: 770, text: `${COMPANY} - Annual Report 2025`, size: 8 }, { x: 300, y: 30, text: `${n}`, size: 8 }, ...body];
}

function prosePage(title: string | null, kinds: (keyof typeof PROSE)[], extra: string[] = []): PdfText[] {
  const out: PdfText[] = [];
  let y = 720;
  if (title) {
    out.push({ x: 72, y, text: title, size: 14 });
    y -= 30;
  }
  const sentences = [...extra];
  for (let i = 0; i < 4; i++) {
    const para = Array.from({ length: 4 }, () => sentence(pick(kinds))).join(" ");
    sentences.push(para);
  }
  // Planted sentences go in the middle paragraph so they're not at a chunk edge.
  if (extra.length) sentences.splice(0, extra.length), sentences.splice(2, 0, ...extra);
  for (const s of sentences) {
    if (y < 120) break;
    y = paragraph(out, s, y);
  }
  return out;
}

export interface Generated {
  name: string;
  bytes: Buffer;
  /** Upload as a new version of this earlier upload. */
  replaces?: string;
}

export function annualReport(): { pdf: Buffer; pages: number; factPages: Record<string, number> } {
  const pages: PdfText[][] = [];
  const factPages: Record<string, number> = {};
  const add = (body: PdfText[], fact?: string) => {
    pages.push(chrome(pages.length + 1, body));
    if (fact) factPages[fact] = pages.length;
  };

  // Front matter
  add([{ x: 72, y: 600, text: COMPANY, size: 24 }, { x: 72, y: 560, text: "Annual Report 2025", size: 18 }]);
  const toc: PdfText[] = [{ x: 72, y: 720, text: "Contents", size: 14 }];
  UNITS.forEach((u, i) => toc.push({ x: 72, y: 690 - i * 16, text: `${i + 1}. ${u}`, size: 10 }));
  add(toc);
  const kf: PdfText[] = [{ x: 72, y: 720, text: "Key figures", size: 14 }];
  let y = paragraph(kf, PLANTED.groupRevenue, 690);
  y = paragraph(kf, PLANTED.employees, y);
  y = paragraph(kf, PLANTED.dividend, y);
  y = paragraph(kf, PLANTED.usHeadcount, y);
  y = paragraph(kf, `${sentence("ops")} ${sentence("ops")}`, y);
  add(kf, "groupRevenue");
  factPages.employees = factPages.groupRevenue!;
  add(prosePage("Letter from the CEO", ["ops", "outlook"], [PLANTED.ebitdaTarget]), "ebitdaTarget");

  UNITS.forEach((unit, ui) => {
    add(prosePage(`${ui + 1}. ${unit}`, ["ops"], unit === "Offshore Supply" ? [PLANTED.dp2] : []), unit === "Offshore Supply" ? "dp2" : undefined);

    // Revenue table: regions x quarters.
    const rev: PdfText[] = [{ x: 72, y: 720, text: `Table ${ui + 1}.1: ${unit} revenue by region (NOK thousands)`, size: 10 }];
    row(rev, 696, ["Region", "Q1", "Q2", "Q3", "Q4"]);
    REGIONS.forEach((r, k) => {
      const q = [0, 1, 2, 3].map(() => fmt(int(12000, 60000)));
      if (unit === "Subsea Services" && r === "West Africa") (q[2] = PLANTED.subseaWestAfrica.Q3), (q[3] = PLANTED.subseaWestAfrica.Q4);
      if (unit === "Offshore Supply" && r === "North Sea") q[3] = PLANTED.offshoreNorthSeaQ4;
      row(rev, 680 - k * 16, [r, ...q]);
    });
    let yy = paragraph(rev, `${sentence("ops")} ${sentence("ops")}`, 520);
    paragraph(rev, sentence("outlook"), yy);
    add(rev, unit === "Subsea Services" ? "subseaWestAfrica" : unit === "Offshore Supply" ? "offshoreNorthSeaQ4" : undefined);

    // Fleet register: a long table across three pages, header repeated on each.
    const fleet = Array.from({ length: 108 }, () => [
      `${pick(VESSEL_A)}${pick(VESSEL_B)} ${pick(VESSEL_C)}`,
      String(int(1998, 2024)),
      fmt(int(900, 9800)),
      `${int(55, 99)}%`,
    ]);
    if (unit === "Bulk Shipping") fleet[57] = [...PLANTED.nordkyn];
    for (let p = 0; p < 3; p++) {
      const pg: PdfText[] = [{ x: 72, y: 720, text: `Table ${ui + 1}.2: ${unit} fleet register${p ? " (continued)" : ""}`, size: 10 }];
      row(pg, 696, ["Vessel", "Built", "Gross tonnage", "Utilisation"]);
      fleet.slice(p * 36, p * 36 + 36).forEach((f, k) => row(pg, 680 - k * 16, f));
      add(pg, unit === "Bulk Shipping" && p === 1 ? "nordkyn" : undefined);
    }

    // Headcount with a footnote.
    const hc: PdfText[] = [{ x: 72, y: 720, text: `Table ${ui + 1}.3: ${unit} employees by site`, size: 10 }];
    row(hc, 696, ["Site", "2024", "2025"]);
    ["Bergen", "Stavanger", "Aberdeen", "Rotterdam", "Singapore", "Houston"].forEach((s, k) => row(hc, 680 - k * 16, [s, fmt(int(40, 900)), fmt(int(40, 900))]));
    hc.push({ x: 72, y: 560, text: unit === "Shipyard and Repair" ? PLANTED.bergenFootnote : "1) Full-time equivalents at 31 December.", size: 8 });
    paragraph(hc, `${sentence("ops")} ${sentence("safety")}`, 530);
    add(hc, unit === "Shipyard and Repair" ? "bergenFootnote" : undefined);

    add(prosePage(`${unit}: safety`, ["safety"], unit === "Harbour Towage" ? [PLANTED.towageLtif] : []), unit === "Harbour Towage" ? "towageLtif" : undefined);
    add(prosePage(`${unit}: operations review`, ["ops"], unit === "Subsea Services" ? [...PLANTED.offHire] : []), unit === "Subsea Services" ? "offHire" : undefined);
    add(prosePage(null, ["ops", "safety"]));
    add(prosePage(`${unit}: outlook`, ["outlook"], unit === "Ferry Operations" ? [PLANTED.ferryProfit] : []), unit === "Ferry Operations" ? "ferryProfit" : undefined);
    add(prosePage(`${unit}: risks`, ["risk"], ui === 0 ? [PLANTED.brent] : []), ui === 0 ? "brent" : undefined);
    add(prosePage(null, ["risk", "outlook"]));
  });

  const gl: PdfText[] = [{ x: 72, y: 720, text: "Appendix: glossary", size: 14 }];
  let gy = 690;
  for (const d of ["Day rate: the daily fee a customer pays to charter a vessel.", PLANTED.utilisation, "Off-hire: a day on which a vessel earns no charter income.", "LTIF: lost-time injuries per million hours worked."]) {
    gy = paragraph(gl, d, gy);
  }
  add(gl, "utilisation");
  return { pdf: makeLayoutPdf(pages), pages: pages.length, factPages };
}

export const POLICY_DOCX = () =>
  makeDocx([
    { heading: "Remote Work Policy", level: 1 },
    "This policy applies to all permanent employees of Halvorsen Maritime Group in office-based roles.",
    { heading: "Eligibility", level: 2 },
    "Employees may work remotely up to three days per week once they have completed their probation period.",
    "Employees on probation may work remotely one day per week with their line manager's agreement.",
    { heading: "Core hours", level: 2 },
    "Remote employees must be reachable during core hours, 10:00 to 14:00 Central European Time.",
    { heading: "Allowances", level: 2 },
    {
      table: [
        ["Allowance", "Amount", "Frequency"],
        ["Home-office equipment", "NOK 6,000", "Every three years"],
        ["Internet", "NOK 400", "Monthly"],
        ["Co-working space", "Up to NOK 2,500", "Monthly"],
      ],
    },
    { heading: "Support", level: 2 },
    "The IT service desk is open from 07:00 to 19:00 on weekdays.",
    { heading: "Approval", level: 2 },
    "Requests are approved by the line manager, who must respond within 10 working days.",
    { bullet: "Requests are made in the HR portal." },
    { bullet: "Refused requests can be appealed to the HR business partner." },
  ]);

export const PRICING_V1 = `# Product Pricing\n\n## Plans\n\nThe Starter plan costs 19 EUR per month and includes 3 users.\n\nThe Pro plan costs 49 EUR per month per user.\n\n## Enterprise\n\nEnterprise contracts include 24/7 phone support and a named account manager.\n`;
export const PRICING_V2 = `# Product Pricing\n\n## Plans\n\nThe Starter plan costs 19 EUR per month and includes 3 users.\n\nThe Team plan costs 29 EUR per month per user and includes shared workspaces.\n\nThe Pro plan costs 59 EUR per month per user.\n\n## Enterprise\n\nEnterprise contracts are priced individually and include a named account manager.\n`;

export function generate(): { docs: Generated[]; reportPages: number; factPages: Record<string, number> } {
  const report = annualReport();
  return {
    reportPages: report.pages,
    factPages: report.factPages,
    docs: [
      { name: "halvorsen-annual-report-2025.pdf", bytes: report.pdf },
      { name: "remote-work-policy.docx", bytes: POLICY_DOCX() },
      { name: "product-pricing.md", bytes: Buffer.from(PRICING_V1) },
      { name: "product-pricing.md", bytes: Buffer.from(PRICING_V2), replaces: "product-pricing.md" },
      { name: "supplier-terms.md", bytes: Buffer.from(INJECTION_MD) },
    ],
  };
}

// `tsx eval/generate.ts` prints the layout so questions.json page numbers can be checked.
// `tsx eval/generate.ts --out <dir>` also writes the files, for uploading by hand (DEMO.md).
// A replacement version goes in `<dir>/v2/` so it keeps the same file name as the version it replaces.
if (import.meta.url === `file://${process.argv[1]}`) {
  const g = generate();
  console.log(`report pages: ${g.reportPages}`);
  console.log(g.factPages);
  const outIdx = process.argv.indexOf("--out");
  const out = outIdx > 0 ? process.argv[outIdx + 1] : undefined;
  for (const d of g.docs) {
    console.log(d.name, d.bytes.length);
    if (!out) continue;
    const dir = resolve(out, d.replaces ? "v2" : ".");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, d.name), d.bytes);
  }
  if (out) console.log(`written to ${resolve(out)}`);
}
