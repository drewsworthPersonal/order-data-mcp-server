# Order data MCP server

A Model Context Protocol server that connects Claude to an order database. Staff ask plain questions in Claude Desktop, such as "which orders are overdue?" or "which carrier was worst last week?", and Claude answers from live data. Claude can also open follow-up tasks and add notes, but only after showing a preview and getting a yes.

The data belongs to **Pinecrest Supply Co.**, a made-up distributor that ships from Memphis to 12 made-up customers through 4 made-up carriers. There are about 240 orders from October to mid December 2026. All of it is generated, and none of it is real.

![MCP Inspector running the on-time report](docs/screenshots/inspector%20report.jpg)

## What Claude can do with it

| Tool | Kind | What it answers |
|---|---|---|
| `search_orders` | read | Orders by number, customer, carrier, status, promised date range, or lateness (delivered late, shipped late, overdue) |
| `get_order` | read | One order in full, with its tasks and notes |
| `late_shipments_report` | read | On-time rate, late and overdue counts by carrier, customer or week |
| `customer_summary` | read | One customer's orders, value, on-time rate, carriers and open tasks |
| `list_open_tasks` | read | Open follow-ups, soonest due first |
| `create_follow_up_task` | write | Opens a task on an order, after preview and confirmation |
| `add_order_note` | write | Adds an internal note, after preview and confirmation |

It also offers two resources (a data dictionary and the recent audit log) and one prompt, `weekly_late_review`, which runs the weekly review and proposes follow-ups without creating any.

## How it keeps writes safe

- **Read and write tools are split.** Read tools carry `readOnlyHint`, so Claude Desktop can treat them differently. Set `ORDER_MCP_READ_ONLY=1` and the write tools are not offered at all.
- **Writes need a preview and a token.** The first call to a write tool returns a preview and a one-time token tied to those exact arguments. The write only happens when the same arguments come back with that token within 10 minutes. If any argument changes, Claude needs a new preview. Tool descriptions tell Claude to show the preview to the user and wait for a yes.
- **Every call is logged.** Each tool call that passes input validation is written to an `audit_log` table with its arguments, outcome (ok, preview or error) and time taken. Calls with bad input are refused before they reach the server code.
- **Input is checked before it reaches the database.** Every argument has a schema: order numbers must look like `PC-24117`, dates must be `YYYY-MM-DD`, and lists are capped at 100 rows. All SQL uses bound parameters.

## Try it

Needs Node 22.18 or newer. Node runs the TypeScript directly, so there is no build step.

```bash
npm install
npm test          # 13 tests
npm run demo      # starts the server over stdio and walks through a short session
```

`npm run demo` prints:

```
Q: "Which carrier was worst last week?"
  Summit Freight      10 orders  on time  28.6%  late 5  overdue 3
  Canyon Logistics    10 orders  on time    70%  late 3  overdue 0
  Ridgeline Express    4 orders  on time   100%  late 0  overdue 0

Q: "Which orders are overdue right now?"
  PC-24210  Northfield Property Group  Summit Freight  promised 2026-12-11
  PC-24207  Granite Peak Outfitters    Summit Freight  promised 2026-12-11
  PC-24206  Maple Row Builders         Summit Freight  promised 2026-12-10

Write: follow-up task on PC-24210
  preview returned, token 08F3-749A (nothing written yet)
  user said yes, task 5 created
```

To click through the tools yourself, use the official MCP Inspector:

```bash
npx @modelcontextprotocol/inspector node src/server.ts
```

## Add it to Claude Desktop

Open Claude Desktop, go to Settings, then Developer, then Edit Config, and add this to `claude_desktop_config.json`. Change the path to where you cloned the repo.

```json
{
  "mcpServers": {
    "pinecrest-orders": {
      "command": "node",
      "args": ["C:\\path\\to\\order-data-mcp-server\\src\\server.ts"],
      "env": { "ORDER_MCP_USER": "your name" }
    }
  }
}
```

Or let the helper add it for you. It backs up the config first and keeps every other setting:

```bash
node tools/add-to-claude-desktop.mjs "<path to claude_desktop_config.json>"
```

Restart Claude Desktop. Then ask, for example:

- "Which orders shipped late this week, and which carrier keeps missing?"
- "Give me a summary of Granite Peak Outfitters."
- "Run the weekly late review for the week of December 7."
- "Open a task for Dana to call Maple Row about PC-24206, due tomorrow." Claude shows the preview and waits for your yes.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `ORDER_DB` | `data/orders.db` | SQLite file. Created and filled with demo data on first run. `:memory:` gives a throwaway copy. |
| `ORDER_MCP_TODAY` | `2026-12-16` | The date the server treats as today, so the demo data always tells the same story. Set it to the real date when the data is live. |
| `ORDER_MCP_READ_ONLY` | off | `1` removes the write tools. |
| `ORDER_MCP_USER` | `claude` | Name stored as `created_by` on tasks and notes. |

## Pointing it at real data

The only code that touches the database is in `src/queries.ts`, and every function takes plain, already validated arguments. To connect a real system, rewrite those functions against Postgres, an ERP API or Airtable, and keep the tool definitions in `src/server.ts` as they are. The tests in `test/server.test.ts` describe the expected behaviour and are the checklist for the swap.

## Files

| Path | What it is |
|---|---|
| `src/server.ts` | Tool, resource and prompt definitions; stdio entry point |
| `src/queries.ts` | All database reads and writes |
| `src/confirm.ts` | Preview and token gate for writes |
| `src/seed.ts` | Schema, lateness view and the demo data generator |
| `src/db.ts` | Opens and seeds the database |
| `tools/demo.ts` | Scripted stdio session |
| `test/server.test.ts` | Tests that run through a real MCP client |
