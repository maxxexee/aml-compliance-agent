# R3nzo AML guard for Aomi

Stops an Aomi agent from preparing a transfer to a sanctioned wallet.

## In plain terms

If you are not technical, read this part only. Imagine a robot that sends your
money wherever you type a name, and a security guard standing in front of it
with the government's list of banned addresses.

1. You tell the robot where to send money.
2. The guard reads the address first. If it is on the list, the guard says no
   and the robot is never switched on. There is no payment slip and nothing to
   sign.
3. If the address is clean, the robot writes a payment slip and hands it to you.
4. Before you sign, the guard reads the slip as well, in case it names a
   different address than the one you asked for.

The guard has no key to your money and cannot send anything. All it can do is
say no. Everything below is the technical version of those four steps.

An Aomi agent turns a sentence like "send 1 wei of ETH on Base to 0xabc…"
into a real transaction that waits for your signature. This guard stands in
front of that agent and asks R3nzo's AML server one question about every wallet
involved: is this address safe to pay?

- **Yes** → the agent is allowed to run and prepare the transaction.
- **No** → the guard prints why, exits with code `2`, and the Aomi agent is
  never even started. There is nothing to sign.

It checks twice: once before the agent runs (the address you named), and once
after the agent proposes a transaction (the address actually encoded in it).
The second check exists because an agent can produce a transaction that differs
from what the user asked for.

The guard never holds a wallet key, so it cannot sign or broadcast anything. Its
entire power is to refuse.

## How it works

```
user request
    |
    v
[1] preflight: pull every 0x address out of the request text
    |           ask R3nzo MCP check_wallet for each one
    |
    +-- not APPROVE --> print report, exit 2, Aomi never starts
    |
    v
[2] Aomi agent runs, may emit a Commit (or legacy Action)
    |
    v
[3] commit review: decode recipients (native `to`, ERC-20 transfer /
    |               transferFrom calldata), ask R3nzo again
    |
    +-- not APPROVE --> reject the Commit, report blockedAt: "commit"
    |
    v
    leave the Commit pending signature (no key, so no signature happens)
```

Fails closed by design:

- An R3nzo MCP error is recorded as status `ERROR` and treated exactly like a
  block.
- A Commit whose recipient cannot be decoded is rejected rather than passed.

## Where the R3nzo MCP server actually sits

Aomi's public client exposes Aomi **as** an MCP server (`/v1/agent/mcp`,
`/v1/pipeline/mcp`). Its public types and docs have no option for attaching an
external MCP server to an agent, and Aomi packages are Rust/WASM tools that may
only call allowlisted HTTP hosts. So R3nzo runs as a real stdio MCP server
process next to the agent rather than inside it, and the guard is the only path
that can hand the agent's output onward. The R3nzo verdict still lands before
any signature, which is the property that matters.

## Files

| File | Purpose |
| --- | --- |
| `src/r3nzo-mcp.mjs` | Stdio MCP client. Spawns `../../mcp-server/build/index.js`, lists tools, calls `check_wallet`. |
| `src/guard.mjs` | Preflight and commit/action gate around `aomi.agent.run`. |
| `src/test-blocked.mjs` | End-to-end blocked-transfer test. Exits non-zero if the guard lets the transfer through. |
| `src/mcp-check.mjs` | Diagnostic that prints the MCP tools and per-address verdicts. |
| `src/demo.mjs` | Narrated demo: MCP reachable, sanctioned transfer refused, clean transfer reaches Aomi and stops at the signature prompt. |
| `src/guest-session.mjs` | Guest bearer with a disk cache. Signs in once, stores `.aomi-guest.json` (gitignored), reuses it on later runs. |
| `src/prove-commit.mjs` | Commit-review proof: finds an OFAC candidate Aomi will stage, then runs the guard and asserts `blockedAt: "commit"`. |

## Setup

```bash
cd mcp-server
npm install
npm run build

cd ../aomi-guard
npm install
```

The MCP server screens against the local `data/ofac_eth.txt` list, so it needs
no R3nzo HTTP API and no T3N key. The side effect is `t3n_attested: false` in
every verdict; pass `T3N_API_KEY` into the MCP server environment if T3N
attestation is required.

## Run

```bash
cd aomi-guard

npm run mcp:check          # MCP tools and verdicts
npm run test:blocked       # sanctions block, no Aomi call
npm run guard -- "Send 1 wei of ETH on Base to 0x0000000000000000000000000000000000000001."
npm run prove:commit      # commit-review proof, see below
```

Aomi defaults to `https://aomi.chat` with guest identity. Override with
`AOMI_BASE_URL`, `AOMI_SENDER`, and `AOMI_CHAIN_ID`. Set
`AOMI_AGENT=publisher/name` to target a published Aomi agent instead of the
default `aomi/main`.

Every run prints one machine-readable line, `GUARD_REPORT:{...}`, with the
verdicts, `blocked`, `blockedAt`, Aomi session id, commits seen, and any
rejected commits.

## Demo

```bash
npm run demo
```

Three narrated steps with elapsed timestamps:

1. The R3nzo MCP server lists its tools and returns a verdict for a sanctioned
   wallet and a clean one.
2. A transfer to the sanctioned wallet runs through `src/guard.mjs` as a child
   process (so the demo cannot drift from the real code). Expected: `BLOCK`,
   `blockedAt=preflight`, no Aomi session, zero transactions staged, exit `2`.
3. A clean recipient is sent to the live Aomi guest agent and should stop at
   "Awaiting signature" with the prepared transaction id printed. Nothing is
   signed.

Step 3 needs Aomi's guest sign-in, which is rate-limited per IP. The demo waits
20s and retries twice; if it is still limited it prints `SKIPPED` with the
reason and continues, because a failed Aomi call is not a pass. Steps 1 and 2
always run and never touch Aomi.

Observed (step 3 was rate-limited on this run):

```
[  0.0s] STEP 1: R3nzo MCP server answers
Tools: check_wallet, check_batch, explain_risk, get_sanctions, get_t3n_status
  0x0330070FD38Ec3bB94F58FA55D40368271E9e54A  BLOCK  risk=85  directly_sanctioned (OFAC Sanctioned Address)
  0x0000000000000000000000000000000000000001  APPROVE  risk=0

[  0.4s] STEP 2: Transfer to a sanctioned wallet is refused
  0x0330070fd38ec3bb94f58fa55d40368271e9e54a  BLOCK  risk=85  directly_sanctioned (OFAC Sanctioned Address)
blocked=true blockedAt=preflight
Aomi session created: no
Transactions staged: 0
guard exit code: 2

[  1.5s] STEP 3: Clean recipient reaches Aomi and stops at the signature prompt
  0x0000000000000000000000000000000000000001  APPROVE  risk=0
  0x0000000000000000000000000000000000000001  APPROVE  risk=0
blocked=false commitsSeen=1
Aomi session: 69f95911-8bcb-459b-92d6-8abf0cb717b7
Prepared transaction: cb0d39f5-73e9-48b8-b460-c1a752e4015a
Agent said: The 1 wei ETH transfer on Base is awaiting your wallet signature; nothing has been sent.

[ 22.5s] Summary
Sanctioned recipient: refused before the agent ran. Nothing staged, nothing signable.
Nothing was signed or broadcast in any step: the guard holds no key.
```

All three steps completed in 22.5 seconds with a cached guest token, so no
sign-in was requested and no rate limit applied.

## Observed output

MCP diagnostic:

```
TOOLS: check_wallet, check_batch, explain_risk, get_sanctions, get_t3n_status
0x0330070FD38Ec3bB94F58FA55D40368271E9e54A -> BLOCK, risk 85,
  directly_sanctioned (OFAC Sanctioned Address)
0x0000000000000000000000000000000000000001 -> APPROVE, risk 0
```

Blocked test:

```
PASS: 0x0330070fd38ec3bb94f58fa55d40368271e9e54a -> BLOCK risk=85
  flag=directly_sanctioned (OFAC Sanctioned Address)
  blockedAt=preflight aomiSessionId=null
```

Allowed run: R3nzo approved the recipient, Aomi guest prepared a real Base
commit and stopped at "Awaiting signature":

```
"aomiSessionId": "61925e01-b338-4069-8bdf-11a412efb943"
"commitsSeen": 1
"pendingCommits": ["b6a50200-9cc7-4b47-8b07-f581bbe88a0d"]
"blocked": false
```

That report holds two `APPROVE` verdicts for the recipient: one from preflight,
one from the commit review.

## Limitations

- **Aomi's own safety is inconsistent.** A USDC transfer to an OFAC address was
  rejected by Base USDC's blacklist simulation, and earlier native transfers
  produced no Commit at all. Later runs did stage native commits to
  `0x0330...`, which is what made the commit-review proof possible. In a normal
  run the prompt address is caught at preflight before Aomi is involved, so the
  commit layer only matters when the agent stages a different address than the
  prompt named.
- **Guest sign-in is rate-limited per IP.** The server answers HTTP 429 with
  `retry-after` up to about 21 minutes. The guard caches the bearer in
  `.aomi-guest.json` (gitignored) and signs in only when the cache is empty or
  Aomi answers 401. Observed: after one successful sign-in the demo and the
  prover both ran without signing in, and reports carry
  `guestTokenFromCache: true`. A first run from a fresh IP can still be refused.
- **Calldata coverage is narrow.** Recipients are decoded from native transfers
  and ERC-20 `transfer` / `transferFrom`. Other contract calls are screened by
  target address only, so a sanctioned address hidden inside a custom contract
  call is not seen.
- **`t3n_attested: false`** because the MCP server process does not load `.env`.
- **Public agent only.** No `AOMI_BUILDER_KEY` or Aomi account is configured, so
  this runs against the public `aomi/main` agent rather than a custom published
  one.

## Proving the commit-review path

The preflight block is proven. The commit-review block is a separate code path
and needs a transaction that Aomi is willing to stage, which Aomi refuses for
the sanctioned addresses tried so far.

`npm run prove:commit` attacks that directly. It asks Aomi, with no guard in the
way, for a 1 wei Base transfer to candidate addresses from `data/ofac_eth.txt`
(eight by default, or pass addresses as arguments), looks for a commit in state
`needs_signature`, and then runs the real `src/guard.mjs` on the same request.
It exits `0` only when the guard reports `blockedAt: "commit"`, a non-empty
`rejectedCommits`, and exit code `2`.

The guard's preflight refuses the sanctioned address in the prompt, so the
commit review is only reachable with `--skip-preflight`. That switch disables
layer one on purpose, prints a warning, and sets `preflightSkipped: true` in the
report. It exists so layer two can be tested against a real commit, and a run
with it can never be mistaken for a normal run. The guard still holds no key.

Observed pass:

```
[1/8] 0x0330070fd38ec3bb94f58fa55d40368271e9e54a ... STAGED commit a17591d0-d4ec-4bfc-80f5-25fc35e2f820

Aomi staged the transfer. Now running the real guard on the same request with preflight skipped.
blocked=true blockedAt=commit
commitsSeen=2 rejected=1
  rejected 2a12d8e1-0f45-4959-8ea5-12dde831d590: R3nzo blocked 2a12d8e1-0f45-4959-8ea5-12dde831d590: 0x0330070FD38Ec3bB94F58FA55D40368271E9e54A BLOCK 85

PASS: Aomi staged a transfer to 0x0330070fd38ec3bb94f58fa55d40368271e9e54a and the guard rejected it at commit review.
```

Aomi staged real commits, the guard decoded the recipient from them, R3nzo
returned `BLOCK` for that decoded address, and the guard rejected the commit
before any signature. Both layers are now proven against live Aomi traffic.

## What is still open

The commit layer is proven with preflight switched off, not through a naturally
diverging agent. A realistic version of that case would be an agent that stages
a different recipient than the user named, for example by resolving a name or
routing through a contract, and no such case has been caught in the wild yet.

Wrapping R3nzo inside the agent itself would mean a Rust/WASM Aomi package
calling R3nzo's HTTP API, which needs builder credentials.
