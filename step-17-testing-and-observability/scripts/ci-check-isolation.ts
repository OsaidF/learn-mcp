// CI only: proves the cross-tenant suite actually RAN (step 17's checklist:
// "the cross-tenant suite runs in CI on every push"). The database tests skip
// themselves when a setting is missing, so "all green" could mean "skipped".
// Reads the JSON report of the integration run and fails unless every test in
// tests/tenancy/ passed and none was skipped.
//
//   node scripts/ci-check-isolation.ts integration.json
import { existsSync, readFileSync } from "node:fs";

type Report = { testResults: { name: string; assertionResults: { status: string; fullName: string }[] }[] };

const file = process.argv[2] ?? "integration.json";
if (!existsSync(file)) {
  console.error(`No ${file}: the integration tests didn't finish, so the cross-tenant suite didn't run. See the integration step's log.`);
  process.exit(1);
}
const report = JSON.parse(readFileSync(file, "utf8")) as Report;
const isolation = report.testResults.filter((suite) => suite.name.replaceAll("\\", "/").includes("/tests/tenancy/"));
const tests = isolation.flatMap((suite) => suite.assertionResults);
const byStatus = Object.groupBy(tests, (t) => t.status);
const passed = byStatus.passed?.length ?? 0;
const notPassed = tests.filter((t) => t.status !== "passed");

console.log(`Cross-tenant suite: ${isolation.length} file(s), ${passed} passed, ${notPassed.length} not passed.`);
for (const t of notPassed.slice(0, 20)) console.log(`  ${t.status}: ${t.fullName}`);
if (isolation.length === 0 || passed === 0 || notPassed.length > 0) {
  console.error("The cross-tenant suite did not fully run and pass. A skipped isolation test counts as a failure here.");
  process.exit(1);
}
