import { openR3nzoMcp } from "./r3nzo-mcp.mjs";

const SANCTIONED = "0x0330070FD38Ec3bB94F58FA55D40368271E9e54A";
const CLEAN = "0x0000000000000000000000000000000000000001";
const addresses = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [SANCTIONED, CLEAN];

const r3nzo = await openR3nzoMcp();
try {
  const tools = await r3nzo.client.listTools();
  console.log("TOOLS:", tools.tools.map((tool) => tool.name).join(", "));
  for (const address of addresses) {
    const verdict = await r3nzo.checkWallet(address);
    console.log(`VERDICT ${address}:`, JSON.stringify(verdict, null, 2));
  }
} finally {
  await r3nzo.close();
}
