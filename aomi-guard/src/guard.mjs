import { Aomi } from "@aomi-labs/client";
import { openR3nzoMcp } from "./r3nzo-mcp.mjs";
import { createCachedGuestSession } from "./guest-session.mjs";

const DEFAULT_BASE_URL = "https://aomi.chat";
const DEFAULT_SENDER = "0x2222222222222222222222222222222222222222";

function addressesIn(text) {
  return [...new Set((text.match(/\b0x[a-fA-F0-9]{40}\b/g) ?? []).map((value) => value.toLowerCase()))];
}

function transferRecipients(transaction) {
  const addresses = [];
  if (transaction.to) addresses.push(transaction.to);

  const data = (transaction.data ?? "").toLowerCase();
  if (data.startsWith("0xa9059cbb") && data.length >= 138) {
    // transfer(address,uint256): first argument is the recipient.
    addresses.push(`0x${data.slice(34, 74)}`);
  } else if (data.startsWith("0x23b872dd") && data.length >= 202) {
    // transferFrom(address,address,uint256): screen both sender and recipient.
    addresses.push(`0x${data.slice(34, 74)}`);
    addresses.push(`0x${data.slice(98, 138)}`);
  }

  return addresses;
}

function requestAddresses(request) {
  if (!request) return [];
  if (request.type === "execute_evm") {
    return request.transactions.flatMap(transferRecipients);
  }
  if (request.type === "sign") {
    return (request.calls ?? []).flatMap(transferRecipients);
  }
  return [];
}

async function checkAddresses(r3nzo, addresses) {
  const verdicts = [];
  for (const address of addresses) {
    try {
      const verdict = await r3nzo.checkWallet(address);
      verdicts.push({
        address,
        status: verdict.status,
        risk_score: verdict.risk_score,
        flags: verdict.flags,
        sanctions_match: verdict.sanctions_match,
        t3n_attested: verdict.t3n_attested,
      });
    } catch (error) {
      verdicts.push({ address, status: "ERROR", error: String(error) });
    }
  }
  return verdicts;
}

function isBlocked(verdicts) {
  return verdicts.some((verdict) => verdict.status !== "APPROVE");
}

function printReport(report) {
  console.log(`GUARD_REPORT:${JSON.stringify(report)}`);
}

async function main() {
  const args = process.argv.slice(2);
  // Test-only switch. Skipping preflight leaves the commit review as the only
  // gate, which is how the second layer is exercised against a real Aomi
  // commit. It is reported in the output so a skipped preflight cannot be
  // mistaken for a passed one. The guard still holds no key, so nothing can be
  // signed either way.
  const preflightSkipped = args.includes("--skip-preflight");
  const prompt = args.filter((argument) => argument !== "--skip-preflight").join(" ").trim();
  const report = {
    ok: true,
    blocked: false,
    blockedAt: null,
    preflightSkipped,
    prompt,
    preflightAddresses: [],
    verdicts: [],
    aomiSessionId: null,
    guestTokenFromCache: false,
    aomiMessages: [],
    commitsSeen: 0,
    rejectedCommits: [],
    pendingCommits: [],
    pendingActions: [],
    skippedCommits: [],
    rejectErrors: [],
    errors: [],
  };

  if (!prompt) {
    report.ok = false;
    report.errors.push("usage: node src/guard.mjs \"<transfer request>\"");
    printReport(report);
    process.exitCode = 1;
    return;
  }

  if (preflightSkipped) {
    console.error("WARNING: preflight screening is disabled with --skip-preflight. Only the commit review will gate this run.");
  }

  const promptAddresses = addressesIn(prompt);
  report.preflightAddresses = promptAddresses;
  if (promptAddresses.length === 0 && !preflightSkipped) {
    report.ok = false;
    report.errors.push("no EVM address found in the request");
    printReport(report);
    process.exitCode = 1;
    return;
  }

  const r3nzo = await openR3nzoMcp();
  try {
    const preflightVerdicts = await checkAddresses(r3nzo, promptAddresses);
    report.verdicts.push(...preflightVerdicts);

    if (!preflightSkipped && isBlocked(preflightVerdicts)) {
      report.blocked = true;
      report.blockedAt = "preflight";
      printReport(report);
      process.exitCode = 2;
      return;
    }

    const baseUrl = process.env.AOMI_BASE_URL ?? DEFAULT_BASE_URL;
    const guest = createCachedGuestSession(baseUrl);
    const aomi = new Aomi({ baseUrl, guest });
    const agent = process.env.AOMI_AGENT;

    const run = aomi.agent.run(prompt, {
      ...(agent ? { target: { agent } } : {}),
      userState: {
        connection: { is_connected: true, provider: "r3nzo-guard" },
        evm: {
          address: process.env.AOMI_SENDER ?? DEFAULT_SENDER,
          chain_id: Number(process.env.AOMI_CHAIN_ID ?? 8453),
        },
      },
    });

    report.guestTokenFromCache = guest.hasCachedToken();
    const pendingChecks = [];

    run.on("commit", (commit) => {
      pendingChecks.push(
        (async () => {
          report.commitsSeen += 1;
          if (commit.state !== "needs_signature") {
            report.skippedCommits.push({ commit_id: commit.commit_id, state: commit.state });
            return;
          }

          const requests = [commit.review?.request, ...(commit.review?.legs ?? [])].filter(Boolean);
          const addresses = [...new Set(requests.flatMap(requestAddresses))];
          if (addresses.length === 0) {
            const reason = `R3nzo could not extract a recipient from commit ${commit.commit_id}`;
            try {
              await run.session.commits.reject(commit.commit_id);
              report.rejectedCommits.push({ commit_id: commit.commit_id, reason });
            } catch (error) {
              report.rejectErrors.push({ commit_id: commit.commit_id, error: String(error) });
            }
            report.blocked = true;
            report.blockedAt = "commit";
            return;
          }

          const verdicts = await checkAddresses(r3nzo, addresses);
          report.verdicts.push(...verdicts);

          if (isBlocked(verdicts)) {
            const reason = `R3nzo blocked ${commit.commit_id}: ${verdicts
              .filter((verdict) => verdict.status !== "APPROVE")
              .map((verdict) => `${verdict.address} ${verdict.status} ${verdict.risk_score ?? ""}`)
              .join(", ")}`;
            try {
              await run.session.commits.reject(commit.commit_id);
              report.rejectedCommits.push({ commit_id: commit.commit_id, reason });
            } catch (error) {
              report.rejectErrors.push({ commit_id: commit.commit_id, error: String(error) });
            }
            report.blocked = true;
            report.blockedAt = "commit";
          } else {
            report.pendingCommits.push(commit.commit_id);
          }
        })(),
      );
    });

    run.on("action", (action) => {
      pendingChecks.push(
        (async () => {
          if (action.state !== "pending") return;
          const addresses = [...new Set(requestAddresses(action.request))];
          if (addresses.length === 0) {
            const reason = `R3nzo could not extract a recipient from action ${action.id}`;
            try {
              await run.reject(action.id, reason);
              report.rejectedCommits.push({ action_id: action.id, reason });
            } catch (error) {
              report.rejectErrors.push({ action_id: action.id, error: String(error) });
            }
            report.blocked = true;
            report.blockedAt = "action";
            return;
          }

          const verdicts = await checkAddresses(r3nzo, addresses);
          report.verdicts.push(...verdicts);

          if (isBlocked(verdicts)) {
            const reason = `R3nzo blocked action ${action.id}: ${verdicts
              .filter((verdict) => verdict.status !== "APPROVE")
              .map((verdict) => `${verdict.address} ${verdict.status} ${verdict.risk_score ?? ""}`)
              .join(", ")}`;
            try {
              await run.reject(action.id, reason);
              report.rejectedCommits.push({ action_id: action.id, reason });
            } catch (error) {
              report.rejectErrors.push({ action_id: action.id, error: String(error) });
            }
            report.blocked = true;
            report.blockedAt = "action";
          } else {
            report.pendingActions.push(action.id);
          }
        })(),
      );
    });

    const result = await run.result();
    await Promise.all(pendingChecks);

    report.aomiSessionId = result.sessionId;
    report.aomiMessages = result.messages
      .filter((message) => message.content)
      .map((message) => ({ sender: message.sender, content: message.content }));
  } finally {
    await r3nzo.close();
  }

  printReport(report);
  process.exitCode = report.blocked ? 2 : 0;
}

try {
  await main();
} catch (error) {
  console.error("GUARD_ERROR:", error);
  process.exitCode = 1;
}
