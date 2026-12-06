/**
 * R1-FIX — startup gate.
 *
 * `npm start` and `npm run dev` run this BEFORE the server binds a port, so a
 * missing required setting stops the process with a message that names the
 * variable. Optional settings (mail, webhook) only warn — chat keeps working.
 */
import "dotenv/config";
import { configProblems } from "../src/server/startup";

const report = configProblems();

for (const warning of report.warnings) {
  console.warn(`WARN  ${warning.name}: ${warning.message}`);
}

if (!report.ok) {
  console.error("");
  console.error(`VoxRelay cannot start — ${report.problems.length} required setting(s) are missing or invalid:`);
  for (const problem of report.problems) {
    console.error(`  - ${problem.name}: ${problem.message}`);
  }
  console.error("");
  process.exit(1);
}

console.log("Startup configuration OK (required settings present).");
