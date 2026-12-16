#!/usr/bin/env node
// MCP server for Pinecrest Supply Co. order data (fictional demo company).
// Read tools answer questions; write tools need a preview and a confirmation
// token; every call lands in the audit_log table.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ConfirmGate } from "./confirm.ts";
import { openDb, todayOf } from "./db.ts";
import * as q from "./queries.ts";

export interface ServerOptions {
  readOnly?: boolean;
  user?: string;
  gate?: ConfirmGate;
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const orderId = z.string().regex(/^\s*PC-\d{5}\s*$/i, "Order numbers look like PC-24117");

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(data: unknown): Result {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 1) }] };
}

function fail(message: string): Result {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function createServer(db: DatabaseSync, opts: ServerOptions = {}): McpServer {
  const user = opts.user ?? process.env.ORDER_MCP_USER ?? "claude";
  const gate = opts.gate ?? new ConfirmGate();
  const today = todayOf(db);
  const server = new McpServer({ name: "pinecrest-orders", version: "1.0.0" });

  // Runs a handler, writes the audit row, and turns thrown errors into tool errors.
  const audited =
    <A,>(tool: string, fn: (args: A) => Result) =>
    async (args: A): Promise<Result> => {
      const start = performance.now();
      let result: Result;
      try {
        result = fn(args);
      } catch (err) {
        console.error(`[${tool}]`, err);
        result = fail(`Internal error in ${tool}. The call was logged.`);
      }
      const text = result.content[0]?.text ?? "";
      const outcome = result.isError ? `error: ${text.slice(0, 120)}` : text.startsWith('{\n "preview"') ? "preview" : "ok";
      q.logCall(db, tool, args, outcome, performance.now() - start);
      return result;
    };

  const READ = { readOnlyHint: true, openWorldHint: false } as const;
  const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;

  server.registerTool(
    "search_orders",
    {
      title: "Search orders",
      description:
        `Find orders by number, customer, carrier, status, lateness or promised delivery date range. ` +
        `Today is ${today}; weeks run Monday to Sunday. Customer and carrier match on part of the name. ` +
        `"late" can be delivered_late (arrived after the promised date), shipped_late (left the warehouse after ship_by), ` +
        `overdue (not delivered and already past the promised date) or any. Returns at most 100 rows, newest promised date first, plus the total match count.`,
      inputSchema: {
        order_id: orderId.optional(),
        customer: z.string().max(80).optional(),
        carrier: z.string().max(80).optional(),
        status: z.enum(["awaiting_shipment", "in_transit", "delivered", "cancelled"]).optional(),
        late: z.enum(["delivered_late", "shipped_late", "overdue", "any"]).optional(),
        promised_from: isoDate.optional(),
        promised_to: isoDate.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ,
    },
    audited("search_orders", (args) => ok(q.searchOrders(db, args))),
  );

  server.registerTool(
    "get_order",
    {
      title: "Get one order",
      description: "Full detail for one order: dates, carrier, tracking, lateness flags, plus its follow-up tasks and notes.",
      inputSchema: { order_id: orderId },
      annotations: READ,
    },
    audited("get_order", ({ order_id }) => {
      const found = q.getOrder(db, order_id);
      return found ? ok(found) : fail(`No order ${order_id.trim().toUpperCase()}. Use search_orders to find the number.`);
    }),
  );

  server.registerTool(
    "late_shipments_report",
    {
      title: "On-time report",
      description:
        `On-time performance for orders promised between two dates (inclusive), grouped by carrier, customer or week. ` +
        `Today is ${today}. on_time_pct counts delivered orders only; overdue_open counts orders not yet delivered and already late.`,
      inputSchema: {
        from: isoDate,
        to: isoDate,
        group_by: z.enum(["carrier", "customer", "week"]).default("carrier"),
      },
      annotations: READ,
    },
    audited("late_shipments_report", ({ from, to, group_by }) =>
      from > to ? fail("from must be on or before to.") : ok(q.lateReport(db, from, to, group_by)),
    ),
  );

  server.registerTool(
    "customer_summary",
    {
      title: "Customer summary",
      description: "Order count, value, on-time rate, carriers used and open follow-up tasks for one customer. Matches on part of the name; if several match, returns the names to choose from.",
      inputSchema: { customer: z.string().min(2).max(80) },
      annotations: READ,
    },
    audited("customer_summary", ({ customer }) => ok(q.customerSummary(db, customer))),
  );

  server.registerTool(
    "list_open_tasks",
    {
      title: "List open follow-up tasks",
      description: "Open follow-up tasks across all orders, soonest due first. Optionally filter by part of the assignee name.",
      inputSchema: { assignee: z.string().max(80).optional() },
      annotations: READ,
    },
    audited("list_open_tasks", ({ assignee }) => ok(q.listOpenTasks(db, assignee))),
  );

  if (opts.readOnly ?? process.env.ORDER_MCP_READ_ONLY === "1") return withExtras(server, db);

  const confirmNote =
    "This is a write. Call it first WITHOUT confirm_token: you get a preview and a token. Show the preview to the user, " +
    "and only after they say yes, call again with the same arguments plus confirm_token. Never confirm on the user's behalf.";

  server.registerTool(
    "create_follow_up_task",
    {
      title: "Create a follow-up task",
      description: `Create a follow-up task on an order, such as calling the customer or chasing the carrier. ${confirmNote}`,
      inputSchema: {
        order_id: orderId,
        title: z.string().min(3).max(200),
        due_date: isoDate,
        assignee: z.string().max(80).optional(),
        confirm_token: z.string().max(20).optional(),
      },
      annotations: WRITE,
    },
    audited("create_follow_up_task", (args) => {
      const { confirm_token, ...task } = args;
      if (!q.orderExists(db, task.order_id)) return fail(`No order ${task.order_id.trim().toUpperCase()}.`);
      if (task.due_date < today) return fail(`due_date ${task.due_date} is in the past (today is ${today}).`);
      if (!confirm_token) {
        const token = gate.issue("create_follow_up_task", task);
        return ok({ preview: { action: "create follow-up task", ...task, order_id: task.order_id.trim().toUpperCase() }, confirm_token: token, expires_in_minutes: 10 });
      }
      const problem = gate.redeem("create_follow_up_task", task, confirm_token);
      if (problem) return fail(problem);
      return ok({ created: true, ...q.createTask(db, task, user) });
    }),
  );

  server.registerTool(
    "add_order_note",
    {
      title: "Add a note to an order",
      description: `Add an internal note to an order (customer called, carrier gave a reason, and so on). ${confirmNote}`,
      inputSchema: {
        order_id: orderId,
        body: z.string().min(3).max(2000),
        confirm_token: z.string().max(20).optional(),
      },
      annotations: WRITE,
    },
    audited("add_order_note", (args) => {
      const { confirm_token, ...note } = args;
      if (!q.orderExists(db, note.order_id)) return fail(`No order ${note.order_id.trim().toUpperCase()}.`);
      if (!confirm_token) {
        const token = gate.issue("add_order_note", note);
        return ok({ preview: { action: "add note", ...note, order_id: note.order_id.trim().toUpperCase() }, confirm_token: token, expires_in_minutes: 10 });
      }
      const problem = gate.redeem("add_order_note", note, confirm_token);
      if (problem) return fail(problem);
      return ok({ added: true, ...q.addNote(db, note, user) });
    }),
  );

  return withExtras(server, db);
}

function withExtras(server: McpServer, db: DatabaseSync): McpServer {
  server.registerResource(
    "data-dictionary",
    "orders://data-dictionary",
    { title: "Order data dictionary", description: "What each order field and lateness flag means.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: DATA_DICTIONARY }] }),
  );

  server.registerResource(
    "audit-log",
    "orders://audit-log",
    { title: "Recent tool calls", description: "The last 50 tool calls with arguments, outcome and time taken.", mimeType: "application/json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(q.recentAudit(db), null, 1) }] }),
  );

  server.registerPrompt(
    "weekly_late_review",
    {
      title: "Weekly late shipment review",
      description: "Review one week's late and overdue orders, rank carriers, and propose follow-ups.",
      argsSchema: { week_start: z.string().optional().describe("Monday of the week, YYYY-MM-DD. Defaults to the current week.") },
    },
    ({ week_start }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text:
              `Review late shipments for the week starting ${week_start ?? "this Monday"}. ` +
              "1) Run late_shipments_report by carrier for that week. 2) List the delivered_late and overdue orders with search_orders. " +
              "3) Check list_open_tasks so you do not duplicate work. 4) Give me a short summary: worst carrier, customers affected, " +
              "and a proposed follow-up task for each overdue order that has none. Do not create any task until I approve it.",
          },
        },
      ],
    }),
  );
  return server;
}

const DATA_DICTIONARY = `# Pinecrest Supply Co. order data

Demo data for a made-up distributor shipping from Memphis, TN. Order numbers look like PC-24117.

| Field | Meaning |
|---|---|
| order_date | Day the customer placed the order |
| ship_by | Promised ship date: one business day after the order |
| shipped_at | Day it left the warehouse (empty until shipped) |
| promised_delivery | Delivery date quoted to the customer |
| delivered_at | Day the carrier delivered (empty until delivered) |
| status | awaiting_shipment, in_transit, delivered or cancelled |
| shipped_late | 1 when shipped_at is after ship_by (a warehouse miss) |
| delivered_late | 1 when delivered_at is after promised_delivery |
| overdue | 1 when not delivered and promised_delivery has passed |
| days_late | Calendar days between promised and actual delivery |

Write tools (create_follow_up_task, add_order_note) always preview first and need a confirmation token.
`;

// Started directly (node src/server.ts): serve over stdio.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const db = openDb();
  const server = createServer(db);
  await server.connect(new StdioServerTransport());
  console.error(`pinecrest-orders MCP server ready (today ${todayOf(db)}, ${process.env.ORDER_MCP_READ_ONLY === "1" ? "read only" : "read and write"})`);
}
