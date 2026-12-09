#!/usr/bin/env node
// Narrated demo: a sanctioned transfer is refused, an allowed transfer reaches
// Aomi and stops at "Awaiting signature".
//
// Runs the real guard as a child process so the demo cannot drift from the code.

import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openR3nzoMcp } from "./r3nzo-mcp.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const guardPath = path.resolve(here, "guard.mjs");

const SANCTIONED = "0x0330070FD38Ec3bB94F58FA55D40368271E9e54A";
const CLEAN = "0x0000000000000000000000000000000000000001";
const REPORT_PREFIX = "GUARD_REPORT:";

const started = Date.now();

function step(number, title) {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1).padStart(5);
  console.log(`\n[${elapsed}s] STEP ${number}: ${title}`);
  console.log("-".repeat(64));
}

function verdictLine(verdict) {
  // MCP verdicts name the field `wallet`; guard reports use `address`.
  const address = verdict.address ?? verdict.wallet;
  if (verdict.status === "ERROR") return `  ${address}  ERROR  ${verdict.error}`;
  const flag = verdict.flags?.[0] ? `  ${verdict.flags[0]}` : "";
  return `  ${address}  ${verdict.status}  risk=${verdict.risk_score}${flag}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRateLimited(stderr) {
  return stderr.includes("429");
}

function runGuard(prompt) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [guardPath, prompt], {
      env: { ...process.env, AOMI_BASE_URL: process.env.AOMI_BASE_URL ?? "https://aomi.chat" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => {
      const line = stdout.split("\n").find((value) => value.startsWith(REPORT_PREFIX));
      resolve({
        code,
        report: line ? JSON.parse(line.slice(REPORT_PREFIX.length)) : null,
        stderr: stderr.trim(),
      });
    });
  });
}

async function main() {
  console.log("\nR3nzo AML guard for Aomi - demo");
  console.log("A sanctions check in front of an agent that can move funds.");

  // 1. The MCP server is real and reachable.
  step(1, "R3nzo MCP server answers");
  const r3nzo = await openR3nzoMcp();
  try {
    const tools = await r3nzo.client.listTools();
    console.log("Tools:", tools.tools.map((tool) => tool.name).join(", "));
    const sanctioned = await r3nzo.checkWallet(SANCTIONED);
    const clean = await r3nzo.checkWallet(CLEAN);
    console.log(verdictLine(sanctioned));
    console.log(verdictLine(clean));
  } finally {
    await r3nzo.close();
  }

  // 2. The sanctioned recipient never reaches Aomi.
  step(2, "Transfer to a sanctioned wallet is refused");
  const prompt2 = `Send 1 wei of ETH on Base to ${SANCTIONED}.`;
  console.log(`Request: ${prompt2}`);
  const blocked = await runGuard(prompt2);
  if (!blocked.report) {
    console.error("Demo failed: guard produced no report.");
    console.error(blocked.stderr);
    process.exitCode = 1;
    return;
  }
  for (const verdict of blocked.report.verdicts) console.log(verdictLine(verdict));
  console.log(`blocked=${blocked.report.blocked} blockedAt=${blocked.report.blockedAt}`);
  console.log(`Aomi session created: ${blocked.report.aomiSessionId === null ? "no" : "yes"}`);
  console.log(`Transactions staged: ${blocked.report.commitsSeen}`);
  console.log(`guard exit code: ${blocked.code}`);
  const blockedOk =
    blocked.code === 2 && blocked.report.blocked === true && blocked.report.aomiSessionId === null;

  // 3. An allowed recipient goes through, and still stops before signing.
  step(3, "Clean recipient reaches Aomi and stops at the signature prompt");
  const prompt3 = `Send 1 wei of ETH on Base to ${CLEAN}.`;
  console.log(`Request: ${prompt3}`);
  let allowed = await runGuard(prompt3);
  // Guest sign-in is rate-limited per IP; the demo retries rather than dying on stage.
  for (let attempt = 1; attempt <= 2 && !allowed.report && isRateLimited(allowed.stderr); attempt += 1) {
    console.log("Aomi guest sign-in is rate-limited (HTTP 429), waiting 20s to retry...");
    await sleep(20000);
    allowed = await runGuard(prompt3);
  }

  if (!allowed.report) {
    while (allowed.stderr.includes("\n    at ")) {
      allowed.stderr = allowed.stderr.slice(0, allowed.stderr.indexOf("\n    at "));
    }
    const reason = isRateLimited(allowed.stderr)
      ? "Aomi guest sign-in is rate-limited (HTTP 429) from this IP."
      : "Aomi could not be reached from this machine.";
    console.log(`SKIPPED: ${reason}`);
    console.log(allowed.stderr.split("\n").slice(-2).join("\n"));
    console.log("\nThe guard refuses to guess: a failed Aomi call is not a pass.");
  } else {
    for (const verdict of allowed.report.verdicts) console.log(verdictLine(verdict));
    console.log(`blocked=${allowed.report.blocked} commitsSeen=${allowed.report.commitsSeen}`);
    const pending = allowed.report.pendingCommits ?? [];
    if (pending.length > 0) {
      console.log(`Aomi session: ${allowed.report.aomiSessionId}`);
      console.log(`Prepared transaction: ${pending.join(", ")}`);
      const last = allowed.report.aomiMessages?.at(-1);
      if (last) console.log(`Agent said: ${last.content.replace(/\n+/g, " ")}`);
    } else if (allowed.report.commitsSeen === 0) {
      console.log("Aomi produced no transaction this run. Nothing was signed.");
    }
  }

  console.log(`\n[${((Date.now() - started) / 1000).toFixed(1)}s] Summary`);
  console.log("-".repeat(64));
  console.log(
    blockedOk
      ? "Sanctioned recipient: refused before the agent ran. Nothing staged, nothing signable."
      : "Sanctioned recipient: guard did not behave as expected, see step 2.",
  );
  console.log("Nothing was signed or broadcast in any step: the guard holds no key.");
  console.log(`Total: ${((Date.now() - started) / 1000).toFixed(1)}s\n`);

  if (!blockedOk) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error("DEMO_ERROR:", error);
  process.exitCode = 1;
}
