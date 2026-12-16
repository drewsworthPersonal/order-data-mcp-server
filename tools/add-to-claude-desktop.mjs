// Adds this server to Claude Desktop's config, keeping everything else as is.
// Usage: node tools/add-to-claude-desktop.mjs <path to claude_desktop_config.json>
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const configPath = process.argv[2];
if (!configPath) throw new Error("Pass the path to claude_desktop_config.json");

const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const config = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : {};
if (existsSync(configPath)) copyFileSync(configPath, `${configPath}.bak-order-mcp`);

config.mcpServers ??= {};
config.mcpServers["pinecrest-orders"] = {
  command: process.execPath,
  args: [serverPath],
  env: { ORDER_MCP_USER: "Drew" },
};
writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
console.log(`Added pinecrest-orders to ${configPath}`);
console.log(JSON.stringify(config.mcpServers["pinecrest-orders"], null, 2));
