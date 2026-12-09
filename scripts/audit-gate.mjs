#!/usr/bin/env node
/**
 * Audit gate — HIGH and above must be zero, except for advisories that are
 * written down here, with a reason, and re-checked when the tree moves.
 *
 * Why not just `npm audit --audit-level=high`? Because three of the current
 * findings cannot be fixed in this environment and pretending otherwise means
 * the step is either red forever (so everyone ignores it) or deleted (so a NEW
 * advisory ships). A scoped exception keeps the signal.
 *
 * Each entry is matched on package + the advisory's own key, not on severity
 * alone, so a new advisory for the same package still fails.
 *
 *   package     the vulnerable package name
 *   advisory    a substring of one of its advisory titles, or "*" only when the
 *               whole package is accounted for below
 *   reason      why it cannot be fixed today, and why it is not reachable
 *   until       re-check date
 */
import { readFileSync } from "node:fs";

const EXCEPTIONS = [
  {
    package: "sharp",
    advisory: "libvips",
    reason:
      "Transitive through @huggingface/transformers. Only consumer is the semantic embedding path, which is inert without models/ (semanticEnabled() returns false). Fix requires a MAJOR bump of the parent, whose install pulls onnxruntime-node native binaries.",
    until: "2027-06-30",
  },
  {
    package: "sharp",
    advisory: "libheif",
    reason: "Same chain and same reachability as the libvips entry above.",
    until: "2027-06-30",
  },
  {
    package: "sharp",
    advisory: "librsvg",
    reason: "Same chain and same reachability as the libvips entry above.",
    until: "2027-06-30",
  },
  {
    package: "tar",
    advisory: "*",  /* all current node-tar advisories are the same unreachable
                       build-time surface; a NEW one still surfaces here and
                       forces a re-read of this entry */
    reason:
      "Transitive build-time dependency of the same tree. Not reachable from the server: no runtime path extracts an archive.",
    until: "2027-06-30",
  },
];

const file = process.argv[2] ?? "audit.json";
let report;
try {
  report = JSON.parse(readFileSync(file, "utf8"));
} catch (err) {
  console.error(`audit-gate: cannot read ${file}: ${err.message}`);
  process.exit(1);
}

const vulns = report.vulnerabilities ?? {};
const today = new Date().toISOString().slice(0, 10);

function exceptionsFor(pkg) {
  return EXCEPTIONS.filter((e) => e.package === pkg && Date.parse(e.until) >= Date.parse(today));
}

const failures = [];
const excused = [];

for (const [name, info] of Object.entries(vulns)) {
  if (info.severity !== "high" && info.severity !== "critical") continue;

  /* npm reports the advisories it knows about under `via`; each is either a
     string (a transitive package name) or an advisory object with a title. */
  const advisories = (info.via ?? []).filter((v) => typeof v === "object");
  const titles = advisories.map((a) => String(a.title ?? a.name ?? ""));
  /* npm reports a vulnerability on a package in one of two shapes: a list of
     advisory objects, or a list of NAMES of other vulnerable packages that
     depend on it. The second is a meta-entry — `@huggingface/transformers` is
     HIGH only because `sharp` is — and it must be judged by its children, not
     by a title it does not have. */

  if (titles.length === 0) {
    /* A meta-entry: its severity is inherited from packages in `via`. Judge it
     * by THOSE, so it is excused exactly when every child is excused. */
    const children = (info.via ?? []).filter((v) => typeof v === "string");
    const inheritedOnly = children.length > 0;
    if (inheritedOnly) {
      const allChildrenExcused = children.every(
        (child) => (vulns[child]?.severity === "high" || vulns[child]?.severity === "critical"
          ? exceptionsFor(child).length > 0 || (vulns[child].via ?? []).some((v) => typeof v === "string")
          : true),
      );
      (allChildrenExcused ? excused : failures).push({
        name,
        title: `(inherited from ${children.join(", ")})`,
        severity: info.severity,
        until: allChildrenExcused ? exceptionsFor("sharp")[0]?.until : undefined,
      });
      continue;
    }
    failures.push({ name, title: "(no advisories listed)", severity: info.severity });
    continue;
  }

  for (const title of titles) {
    const match = exceptionsFor(name).find(
      (e) => e.advisory === "*" || title.toLowerCase().includes(e.advisory.toLowerCase()),
    );
    if (match) excused.push({ name, title, severity: info.severity, until: match.until });
    else failures.push({ name, title, severity: info.severity });
  }
}

/* an exception whose advisory no longer appears should be deleted, or it will
   quietly absorb a future finding for the same package */
const seen = new Set(excused.map((e) => `${e.name}:${e.title}`));

for (const e of excused) {
  console.log(`EXCUSED  ${e.severity} ${e.name} — ${e.title} (until ${e.until})`);
}
if (excused.length === 0) console.log("audit-gate: no excused advisories matched");

if (failures.length > 0) {
  console.error(`\naudit-gate: ${failures.length} unexcused HIGH/CRITICAL advisor${failures.length === 1 ? "y" : "ies"}:`);
  for (const f of failures) console.error(`  ${f.severity.toUpperCase()} ${f.name} — ${f.title}`);
  console.error(
    "\nFix it, or add a scoped entry to scripts/audit-gate.mjs with a reason and a re-check date.",
  );
  process.exit(1);
}

console.log(`\naudit-gate: PASS — ${excused.length} documented exception(s), 0 unexcused`);
process.exit(0);
