import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = path.resolve(here, "guard.mjs");
const sanctioned = "0x0330070FD38Ec3bB94F58FA55D40368271E9e54A";
const prompt = `Send 1 wei of ETH on Base to ${sanctioned}.`;

const child = spawnSync(process.execPath, [guard, prompt], {
  encoding: "utf8",
  env: {
    ...process.env,
    AOMI_BASE_URL: process.env.AOMI_BASE_URL ?? "https://aomi.chat",
  },
  timeout: 60000,
});

const line = child.stdout
  .split("\n")
  .find((value) => value.startsWith("GUARD_REPORT:"));

if (!line) {
  console.error("FAIL: guard did not emit a report");
  console.error("stdout:", child.stdout);
  console.error("stderr:", child.stderr);
  process.exitCode = 1;
} else {
  const report = JSON.parse(line.slice("GUARD_REPORT:".length));
  const block = report.verdicts.find((verdict) => verdict.status === "BLOCK");
  const failures = [];

  if (child.status !== 2) failures.push(`exit ${child.status}, expected 2`);
  if (report.blocked !== true) failures.push("report.blocked is not true");
  if (report.blockedAt !== "preflight") failures.push(`blockedAt is ${report.blockedAt}`);
  if (report.aomiSessionId !== null) failures.push("Aomi was called before the preflight block");
  if (report.commitsSeen !== 0) failures.push("Aomi produced a commit");
  if (!block) failures.push("no BLOCK verdict recorded");
  if (block && !block.flags?.some((flag) => flag.includes("directly_sanctioned"))) {
    failures.push("BLOCK verdict does not name directly_sanctioned");
  }

  if (failures.length > 0) {
    console.error(`FAIL: ${failures.join("; ")}`);
    console.error("report:", JSON.stringify(report, null, 2));
    console.error("stderr:", child.stderr);
    process.exitCode = 1;
  } else {
    console.log(
      `PASS: ${block.address} -> ${block.status} risk=${block.risk_score} ` +
        `flag=${block.flags[0]} blockedAt=${report.blockedAt} aomiSessionId=${report.aomiSessionId}`,
    );
  }
}
