// Starts the server over stdio, the same way Claude Desktop does, and walks
// through a short session: a question, a report, and a confirmed write.
// Uses a throwaway database so the demo never changes data/orders.db.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("../src/server.ts", import.meta.url));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: { ...process.env, ORDER_DB: ":memory:", ORDER_MCP_USER: "demo" } as Record<string, string>,
  stderr: "ignore",
});
const client = new Client({ name: "demo", version: "1.0.0" });
await client.connect(transport);

async function call(name: string, args: Record<string, unknown>) {
  const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  const text = res.content[0].text;
  if (res.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

const { tools } = await client.listTools();
console.log(`Connected. ${tools.length} tools: ${tools.map((t) => t.name).join(", ")}\n`);

console.log('Q: "Which carrier was worst last week?"');
const report = await call("late_shipments_report", { from: "2026-12-07", to: "2026-12-13", group_by: "carrier" });
for (const r of report.rows) {
  console.log(`  ${r.grp.padEnd(18)} ${String(r.orders).padStart(3)} orders  on time ${String(r.on_time_pct ?? "n/a").padStart(5)}%  late ${r.delivered_late}  overdue ${r.overdue_open}`);
}

console.log('\nQ: "Which orders are overdue right now?"');
const overdue = await call("search_orders", { late: "overdue" });
for (const o of overdue.orders) console.log(`  ${o.id}  ${o.customer.padEnd(26)} ${o.carrier}  promised ${o.promised_delivery}`);

const target = overdue.orders[0];
console.log(`\nWrite: follow-up task on ${target.id}`);
const args = { order_id: target.id, title: `Call ${target.customer} with a new delivery date`, due_date: "2026-12-17", assignee: "Dana (customer service)" };
const preview = await call("create_follow_up_task", args);
console.log(`  preview returned, token ${preview.confirm_token} (nothing written yet)`);
const done = await call("create_follow_up_task", { ...args, confirm_token: preview.confirm_token });
console.log(`  user said yes, task ${done.task_id} created`);

const audit = await client.readResource({ uri: "orders://audit-log" });
const rows = JSON.parse((audit.contents[0] as { text: string }).text) as { tool: string; outcome: string }[];
console.log(`\nAudit log: ${rows.length} calls -> ${rows.reverse().map((r) => `${r.tool} (${r.outcome})`).join(", ")}`);
await client.close();
