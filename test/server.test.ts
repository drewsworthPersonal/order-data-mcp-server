import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openDb } from "../src/db.ts";
import { ConfirmGate } from "../src/confirm.ts";
import { createServer } from "../src/server.ts";
import { addBusinessDays } from "../src/seed.ts";

async function connect(opts: { readOnly?: boolean; gate?: ConfirmGate } = {}) {
  const db = openDb(":memory:");
  const server = createServer(db, { user: "test", ...opts });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = res.content[0].text;
    return { isError: !!res.isError, text, json: res.isError ? null : JSON.parse(text) };
  };
  return { db, client, call };
}

test("seed data is the same on every run", () => {
  const a = openDb(":memory:").prepare("SELECT COUNT(*) AS n, SUM(value_usd) AS v FROM orders").get();
  const b = openDb(":memory:").prepare("SELECT COUNT(*) AS n, SUM(value_usd) AS v FROM orders").get();
  assert.deepEqual(a, b);
  assert.ok((a as { n: number }).n > 200);
});

test("business days skip weekends", () => {
  assert.equal(addBusinessDays("2026-12-11", 1), "2026-12-14"); // Friday to Monday
  assert.equal(addBusinessDays("2026-12-14", 3), "2026-12-17");
});

test("lists read and write tools with the right hints", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(byName).sort(), [
    "add_order_note", "create_follow_up_task", "customer_summary", "get_order",
    "late_shipments_report", "list_open_tasks", "search_orders",
  ]);
  assert.equal(byName.search_orders.annotations?.readOnlyHint, true);
  assert.equal(byName.create_follow_up_task.annotations?.readOnlyHint, false);
  assert.match(byName.search_orders.description ?? "", /Today is 2026-12-16/);
});

test("read only mode hides the write tools", async () => {
  const { client } = await connect({ readOnly: true });
  const names = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(!names.includes("create_follow_up_task"));
  assert.ok(!names.includes("add_order_note"));
  assert.ok(names.includes("search_orders"));
});

test("overdue search finds the stuck Summit Freight orders", async () => {
  const { call } = await connect();
  const { json } = await call("search_orders", { late: "overdue" });
  assert.equal(json.total_matches, 3);
  for (const o of json.orders) {
    assert.equal(o.carrier, "Summit Freight");
    assert.equal(o.status, "in_transit");
    assert.ok(o.promised_delivery < "2026-12-16");
  }
});

test("late report totals match a direct count", async () => {
  const { call, db } = await connect();
  const { json } = await call("late_shipments_report", { from: "2026-12-07", to: "2026-12-13", group_by: "carrier" });
  const direct = db
    .prepare("SELECT SUM(delivered_late) AS late FROM order_view WHERE status != 'cancelled' AND promised_delivery BETWEEN '2026-12-07' AND '2026-12-13'")
    .get() as { late: number };
  assert.equal(json.totals.delivered_late, direct.late);
  assert.equal(json.rows.reduce((s: number, r: { delivered_late: number }) => s + r.delivered_late, 0), direct.late);
  const worst = json.rows[0];
  assert.equal(worst.grp, "Summit Freight");
});

test("bad input is rejected before it reaches the database", async () => {
  const { call } = await connect();
  const bad = await call("get_order", { order_id: "1; DROP TABLE orders" });
  assert.equal(bad.isError, true);
  const backwards = await call("late_shipments_report", { from: "2026-12-10", to: "2026-12-01" });
  assert.equal(backwards.isError, true);
  const missing = await call("get_order", { order_id: "PC-99999" });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /No order PC-99999/);
});

test("customer search with several matches asks which one", async () => {
  const { call } = await connect();
  const { json } = await call("customer_summary", { customer: "Ma" });
  assert.ok(json.matches.includes("Maple Row Builders"));
  assert.ok(json.matches.includes("Tidewater Marine Supply"));
  const one = await call("customer_summary", { customer: "maple" });
  assert.equal(one.json.customer.name, "Maple Row Builders");
  assert.ok(one.json.stats.orders > 0);
});

test("write needs a preview, then the same arguments with the token", async () => {
  const { call, db } = await connect();
  const args = { order_id: "pc-24206", title: "Call Maple Row with new delivery date", due_date: "2026-12-17", assignee: "Dana" };
  const before = (db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n;

  const preview = await call("create_follow_up_task", args);
  assert.equal(preview.json.preview.order_id, "PC-24206");
  const token = preview.json.confirm_token as string;
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n, before, "preview must not write");

  const changed = await call("create_follow_up_task", { ...args, due_date: "2026-12-18", confirm_token: token });
  assert.equal(changed.isError, true, "changed arguments need a new preview");

  const done = await call("create_follow_up_task", { ...args, confirm_token: token });
  assert.equal(done.json.created, true);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n, before + 1);

  const replay = await call("create_follow_up_task", { ...args, confirm_token: token });
  assert.equal(replay.isError, true, "a token works once");

  const order = await call("get_order", { order_id: "PC-24206" });
  assert.equal(order.json.tasks.at(-1).created_by, "test");
});

test("made up or expired tokens never write", async () => {
  let now = 1_000_000;
  const gate = new ConfirmGate(() => now);
  const { call, db } = await connect({ gate });
  const args = { order_id: "PC-24210", body: "Summit says the trailer leaves Memphis tomorrow." };
  const guess = await call("add_order_note", { ...args, confirm_token: "ABCD-1234" });
  assert.equal(guess.isError, true);
  const { json } = await call("add_order_note", args);
  now += 11 * 60 * 1000;
  const late = await call("add_order_note", { ...args, confirm_token: json.confirm_token });
  assert.equal(late.isError, true);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM notes").get() as { n: number }).n, 0);
});

test("past due dates are refused", async () => {
  const { call } = await connect();
  const res = await call("create_follow_up_task", { order_id: "PC-24206", title: "Too late", due_date: "2026-12-01" });
  assert.equal(res.isError, true);
});

test("every call is written to the audit log", async () => {
  const { call, db } = await connect();
  await call("search_orders", { carrier: "Summit" });
  await call("get_order", { order_id: "PC-99999" });
  await call("add_order_note", { order_id: "PC-24210", body: "Preview only" });
  const rows = db.prepare("SELECT tool, outcome FROM audit_log ORDER BY id").all() as { tool: string; outcome: string }[];
  assert.deepEqual(rows.map((r) => r.tool), ["search_orders", "get_order", "add_order_note"]);
  assert.equal(rows[0].outcome, "ok");
  assert.match(rows[1].outcome, /^error/);
  assert.equal(rows[2].outcome, "preview");
});

test("resources and the review prompt are listed", async () => {
  const { client } = await connect();
  const { resources } = await client.listResources();
  assert.deepEqual(resources.map((r) => r.uri).sort(), ["orders://audit-log", "orders://data-dictionary"]);
  const dict = await client.readResource({ uri: "orders://data-dictionary" });
  assert.match((dict.contents[0] as { text: string }).text, /overdue/);
  const prompt = await client.getPrompt({ name: "weekly_late_review", arguments: { week_start: "2026-12-07" } });
  assert.match((prompt.messages[0].content as { text: string }).text, /Do not create any task until I approve/);
});
