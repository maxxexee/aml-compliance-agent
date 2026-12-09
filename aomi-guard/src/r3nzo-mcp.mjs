import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultEntry = path.resolve(here, "../../mcp-server/build/index.js");

export async function openR3nzoMcp({ entry = process.env.R3NZO_MCP_ENTRY ?? defaultEntry } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: path.dirname(entry),
    stderr: "pipe",
  });
  const client = new Client({ name: "r3nzo-aomi-guard", version: "0.1.0" });

  await client.connect(transport);

  return {
    client,
    async checkWallet(address) {
      const result = await client.callTool({
        name: "check_wallet",
        arguments: { wallet: address },
      });
      const text = result.content?.find((item) => item.type === "text")?.text;
      if (!text) throw new Error("R3nzo MCP returned no text content");
      return JSON.parse(text);
    },
    async close() {
      await client.close();
    },
  };
}
