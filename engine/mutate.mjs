// Builds a synthetic follow-up snapshot from a real one, so the mint rule can be
// tested end to end without waiting a day.
//
//   node engine/mutate.mjs --snapshot scraper/data/snapshots/full-2026-12-13 \
//                          --out scraper/data/snapshots/sim-2026-12-14 \
//                          --release 3 --return 2 --new 2
//
// --release  N currently incarcerated rows become `In Community Probation`
// --return   N currently community rows become `Incarcerated Incarcerated`
// --new      N fresh MDOC numbers appear as `Incarcerated Incarcerated`

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const arg = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const SNAP = arg("snapshot");
const OUT = arg("out");
const N_RELEASE = Number(arg("release", "3"));
const N_RETURN = Number(arg("return", "2"));
const N_NEW = Number(arg("new", "2"));
if (!SNAP || !OUT) {
  console.error("usage: node engine/mutate.mjs --snapshot <dir> --out <dir> [--release N] [--return N] [--new N]");
  process.exit(1);
}

const rows = (await readFile(path.join(SNAP, "rows.jsonl"), "utf8"))
  .split("\n").filter(Boolean).map((l) => JSON.parse(l));

// dedupe on MDOC the same way the ingester does
const seen = new Set();
const base = rows.filter((r) => (seen.has(r.mdoc_number) ? false : seen.add(r.mdoc_number)));
const isInc = (r) => /^Incarcerated/.test(r.status || "");

const incarc = base.filter(isInc);
const community = base.filter((r) => !isInc(r));

const changed = new Map(); // mdoc -> new row
const released = incarc.slice(0, N_RELEASE);
for (const r of released) {
  changed.set(r.mdoc_number, { ...r, status: "In Community Probation", location: "Community - Portland (Main Office)" });
}
const returned = community.slice(0, N_RETURN);
for (const r of returned) {
  changed.set(r.mdoc_number, { ...r, status: "Incarcerated Incarcerated", location: "Facility - Maine State Prison" });
}

const fresh = [];
let mdoc = 990001;
for (let i = 0; i < N_NEW; i++, mdoc++) {
  fresh.push({
    ...incarc[0],
    mdoc_number: String(mdoc),
    name: `Testperson, Sample ${i + 1}`,
    status: "Incarcerated Incarcerated",
    location: "Facility - Maine Correctional Center",
  });
}

const out = [
  ...base.map((r) => changed.get(r.mdoc_number) || r),
  ...fresh,
];

await mkdir(OUT, { recursive: true });
await writeFile(path.join(OUT, "rows.jsonl"), out.map((r) => JSON.stringify(r)).join("\n") + "\n");
await writeFile(
  path.join(OUT, "meta.json"),
  JSON.stringify(
    {
      derived_from: SNAP,
      generated_at: new Date().toISOString(),
      rows: out.length,
      released: released.map((r) => r.mdoc_number),
      returned: returned.map((r) => r.mdoc_number),
      fresh: fresh.map((r) => r.mdoc_number),
    },
    null,
    2
  )
);

console.log(`wrote ${OUT}: ${out.length} rows`);
console.log(`  released ${N_RELEASE}, returned ${N_RETURN}, new ${N_NEW}`);
console.log(`  expect: +${N_RETURN + N_NEW} mints, ${N_RELEASE} releases, 0 mints from releases`);
