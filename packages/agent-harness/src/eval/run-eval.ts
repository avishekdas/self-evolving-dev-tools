import { runEvalSuite } from "./benchmark.js";

async function main(): Promise<void> {
  console.log("\n=== Project 1 Phase B — Deterministic Eval Benchmark Suite ===\n");
  const report = await runEvalSuite();

  for (const r of report.results) {
    const badge = r.passed ? "PASS" : "FAIL";
    console.log(`[${badge}] (${r.category}) ${r.name} (${r.durationMs}ms) — ${r.detail}`);
  }

  console.log(
    `\nSummary: ${report.passed}/${report.total} passed, ${report.failed} failed (${report.durationMs}ms)\n`
  );

  if (report.failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
