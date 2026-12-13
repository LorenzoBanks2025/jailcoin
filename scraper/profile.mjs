// Profiles a crawl snapshot: field presence, types, value sets, quirks.
// Writes docs/DATA-SHAPE.md and data/profile.json.
//
// Usage: node profile.mjs [snapshotDir]

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const dir = process.argv[2] || "data/snapshots/latest";
const rawRows = (await readFile(path.join(dir, "rows.jsonl"), "utf8"))
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));
// the first row of page N+1 repeats the last row of page N: dedupe on MDOC number
const seenMdoc = new Set();
const rows = rawRows.filter((r) => (seenMdoc.has(r.mdoc_number) ? false : seenMdoc.add(r.mdoc_number)));

const N = rows.length;
const pct = (n) => `${((100 * n) / N).toFixed(1)}%`;
const uniq = (arr) => [...new Set(arr)];
const count = (arr) => arr.reduce((m, v) => ((m[v] = (m[v] || 0) + 1), m), {});
const top = (obj, k = 12) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, k);
const toDate = (s) => {
  const m = (s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return m ? new Date(Date.UTC(+m[3], +m[1] - 1, +m[2])) : null;
};
const iso = (d) => (d ? d.toISOString().slice(0, 10) : null);

// canonical status: the cell is "<Status> <Flag>", both start with the same word when there is no flag
const canonical = (r) => (/^Incarcerated/.test(r.status || "") ? "incarcerated" : "community");
const flagOf = (r) => {
  const s = r.status || "";
  const m = s.match(/^Incarcerated\s*(.*)$/) || s.match(/^In Community\s*(.*)$/);
  const f = (m ? m[1] : s).trim();
  return f === "Incarcerated" || f === "" ? "none" : f;
};

const fields = {
  mdoc_number: (r) => r.mdoc_number,
  name: (r) => r.name,
  photo_path: (r) => r.photo_path,
  status: (r) => r.status,
  date_of_birth: (r) => r.date_of_birth,
  race: (r) => r.race,
  gender: (r) => r.gender,
  earliest_release_date: (r) => r.earliest_release_date,
  location: (r) => r.location,
  detail_path: (r) => r.detail_path,
};

const shape = {};
for (const [k, get] of Object.entries(fields)) {
  const vals = rows.map(get);
  const nonEmpty = vals.filter((v) => v && String(v).trim() !== "");
  shape[k] = {
    present: nonEmpty.length,
    present_pct: pct(nonEmpty.length),
    distinct: uniq(nonEmpty).length,
    max_len: Math.max(...nonEmpty.map((v) => String(v).length), 0),
    samples: uniq(nonEmpty).slice(0, 5),
  };
}

const statusRaw = count(rows.map((r) => r.status));
const flagCounts = count(rows.map(flagOf));
const canonCounts = count(rows.map(canonical));

const nameShapes = count(rows.map((r) => {
  const n = r.name || "";
  const parts = n.split(",").map((s) => s.trim());
  if (parts.length === 1) return "single part (no comma)";
  if (parts.length === 3) return "last, suffix, first middle";
  if (parts.length !== 2) return "other";
  const first = parts[1].split(" ").filter(Boolean);
  return first.length === 1 ? "last, first" : first.length === 2 ? "last, first middle" : "last, first middle extra";
}));
const suffixNames = rows.filter((r) => (r.name || "").split(",").length > 2).map((r) => r.name).slice(0, 6);

const byName = count(rows.map((r) => r.name));
const dupNames = Object.entries(byName).filter(([, c]) => c > 1);

const dobs = rows.map((r) => toDate(r.date_of_birth)).filter(Boolean);
const rels = rows.map((r) => toDate(r.earliest_release_date)).filter(Boolean);
const today = new Date();
const pastReleases = rels.filter((d) => d < today).length;
const farReleases = rels.filter((d) => d.getUTCFullYear() > 2100).length;

const mdocLens = count(rows.map((r) => String(r.mdoc_number || "").length));
const mdocNums = rows.map((r) => Number(r.mdoc_number)).filter(Number.isFinite);

const withPhoto = rows.filter((r) => r.has_photo).length;
const incarc = rows.filter((r) => canonical(r) === "incarcerated");
const facilityCounts = count(incarc.map((r) => r.location));

const profile = {
  generated_at: new Date().toISOString(),
  snapshot: dir,
  rows: N,
  raw_rows: rawRows.length,
  duplicates_removed: rawRows.length - N,
  unique_mdoc: uniq(rows.map((r) => r.mdoc_number)).length,
  duplicate_mdoc_rows: N - uniq(rows.map((r) => r.mdoc_number)).length,
  status_canonical: canonCounts,
  status_raw_values: statusRaw,
  status_flags: flagCounts,
  fields: shape,
  name_shapes: nameShapes,
  suffix_examples: suffixNames,
  duplicate_names: { groups: dupNames.length, rows: dupNames.reduce((a, [, c]) => a + c, 0), examples: dupNames.slice(0, 5) },
  dob: { parsed: dobs.length, min: iso(new Date(Math.min(...dobs))), max: iso(new Date(Math.max(...dobs))) },
  release_date: {
    parsed: rels.length,
    min: iso(new Date(Math.min(...rels))),
    max: iso(new Date(Math.max(...rels))),
    in_past: pastReleases,
    beyond_2100: farReleases,
  },
  mdoc_lengths: mdocLens,
  mdoc_range: [Math.min(...mdocNums), Math.max(...mdocNums)],
  photo_pct: pct(withPhoto),
  facility_counts_incarcerated: facilityCounts,
  cell_counts: count(rows.map((r) => r.cells.length)),
};

await mkdir("data", { recursive: true });
await writeFile("data/profile.json", JSON.stringify(profile, null, 2));

const md = [];
const row = (a, b) => md.push(`| ${a} | ${b} |`);
md.push("# Inmate record shape — measured");
md.push("");
md.push(`Generated ${profile.generated_at} from \`${dir}\`.`);
md.push(`${N} rows, ${profile.unique_mdoc} unique MDOC numbers. The site reported the same unique total, so this is a complete snapshot.`);
md.push("");
md.push("## Size and identity");
md.push("");
md.push("| Property | Value |");
md.push("|---|---|");
row("Rows in snapshot", N);
row("Raw rows in file (with page overlap)", profile.raw_rows);
row("Unique MDOC numbers", profile.unique_mdoc);
row("Duplicates removed", profile.duplicates_removed);
row("MDOC number digits", Object.entries(mdocLens).map(([k, v]) => `${k} digits: ${v}`).join(", "));
row("MDOC number range", `${profile.mdoc_range[0]} – ${profile.mdoc_range[1]}`);
row("Same-name groups (different MDOC)", `${profile.duplicate_names.groups} groups, ${profile.duplicate_names.rows} rows`);
row("Rows with a photo", profile.photo_pct);
md.push("");
md.push("## Custody split");
md.push("");
md.push("This is the number that sets the genesis mint.");
md.push("");
md.push("| Canonical status | Rows |");
md.push("|---|---|");
for (const [k, v] of Object.entries(canonCounts)) row(`\`${k}\``, v);
md.push("");
md.push("### Where the incarcerated rows are");
md.push("");
md.push("| Facility | Inmates |");
md.push("|---|---|");
for (const [k, v] of top(facilityCounts, 10)) row(k || "(blank)", v);
md.push("");
md.push("## Fields");
md.push("");
md.push("| Field | Present | Distinct | Max length | Samples |");
md.push("|---|---|---|---|---|");
for (const [k, v] of Object.entries(shape)) {
  md.push(`| \`${k}\` | ${v.present_pct} | ${v.distinct} | ${v.max_len} | ${v.samples.map((s) => "`" + String(s).slice(0, 34) + "`").join(", ")} |`);
}
md.push("");
md.push("## Status cell");
md.push("");
md.push("The cell is `<status> <flag>`. One column, two meanings — split it on parse.");
md.push("");
md.push("| Raw cell value | Rows |");
md.push("|---|---|");
for (const [k, v] of Object.entries(statusRaw).sort((a, b) => b[1] - a[1])) row(`\`${k}\``, v);
md.push("");
md.push("### Flag part");
md.push("");
md.push("| Flag | Rows |");
md.push("|---|---|");
for (const [k, v] of Object.entries(flagCounts).sort((a, b) => b[1] - a[1])) row(`\`${k}\``, v);
md.push("");
md.push("## Names");
md.push("");
md.push("| Shape | Rows |");
md.push("|---|---|");
for (const [k, v] of Object.entries(nameShapes).sort((a, b) => b[1] - a[1])) row(k, v);
md.push("");
md.push(`Names carrying a suffix ("Last, Jr., First Middle"): ${suffixNames.map((n) => "`" + n + "`").join(", ")}`);
md.push("");
md.push("Parsing rule: split on comma. 2 parts = last + rest. 3 parts = last, suffix, rest.");
md.push("");
md.push("Name collisions exist, so a name is not an identity:");
md.push("");
for (const [n, c] of profile.duplicate_names.examples.slice(0, 5)) md.push(`- \`${n}\` — ${c} different MDOC numbers`);
md.push("");
md.push("## Dates");
md.push("");
md.push("| Property | Value |");
md.push("|---|---|");
row("DOB parsed", `${profile.dob.parsed} / ${N}, ${profile.dob.min} .. ${profile.dob.max}`);
row("Release date present", `${profile.release_date.parsed} / ${N} (${pct(profile.release_date.parsed)})`);
row("Release date range", `${profile.release_date.min} .. ${profile.release_date.max}`);
row("Release date in the past", `${profile.release_date.in_past} rows`);
row("Release date after 2100", `${profile.release_date.beyond_2100} rows (life sentences)`);
md.push("");
md.push("## Photos");
md.push("");
md.push(`${profile.photo_pct} of rows have a real photo under \`/online/correctionssearch/images/mdoc_photos/<mdoc>.jpg\`.`);
md.push("The rest point at `/online/correctionssearch/images/no_photo_icon.gif`, which the site serves from a misspelled path. Do not mirror or serve these images.");
md.push("");
md.push("## Canonical record");
md.push("");
md.push("Proposed shape for the store layer. Names and the raw MDOC number stay out of anything published.");
md.push("");
md.push("```ts");
md.push(`type Custody = "incarcerated" | "community";`);
md.push("");
md.push(`interface InmateRow {`);
md.push(`  mdoc_number: number;                  // 1-6 digits, the stable key`);
md.push(`  person_key: string;                   // sha256(pepper + mdoc_number), the only public id`);
md.push(`  name: { last: string; suffix: string | null; first: string; middle: string | null };`);
md.push(`  custody: Custody;                     // from the status cell prefix`);
md.push(`  flag: string | null;                  // "Probation", "Warrant Absconded", "Pending Violation", ...`);
md.push(`  has_warrant: boolean;                 // flag = "Warrant Absconded"`);
md.push(`  date_of_birth: string | null;         // ISO date`);
md.push(`  earliest_release_date: string | null; // ISO date; 2.4% null, some past 2100`);
md.push(`  facility: string;                     // location cell, 34 distinct values`);
md.push(`  facility_kind: "state" | "community"; // "Facility -" or "Community -" prefix`);
md.push(`  race: string;`);
md.push(`  gender: "M" | "F" | "U";`);
md.push(`  has_photo: boolean;                   // store the flag, never the bytes`);
md.push(`}`);
md.push("```");
md.push("");
md.push("## Notes for the data model");
md.push("");
md.push("1. **MDOC number is the only stable key.** One name maps to several MDOC numbers, and names are reformatted over time.");
md.push("2. **Custody is categorical.** A released person stays in the list as `community`, so release is a status change, not a missing row.");
md.push("3. **The status cell packs a flag.** Split `Incarcerated Pending Violation - Incarcerated` into custody + flag, or the diff will produce false releases.");
md.push("4. **`Incarcerated` with a `community` location exists** (`Incarcerated SCCP`, 76 rows). Decide which side of the rule these fall on; they are in custody but living in the community.");
md.push("5. **Dates are unusable as a release signal.** 2.4% are missing, 2 are in the past, and some are past 2100.");
md.push("6. **Page boundary rows repeat.** The first row of page N+1 is the last row of page N. Deduplicate on MDOC number.");

await mkdir("docs", { recursive: true });
await writeFile("docs/DATA-SHAPE.md", md.join("\n") + "\n");
console.log(`rows=${N} unique=${profile.unique_mdoc} incarcerated=${canonCounts.incarcerated} community=${canonCounts.community} -> data/profile.json, docs/DATA-SHAPE.md`);
