// Every database read and write the server can do. Each function takes plain,
// already validated arguments and uses bound parameters only: no string-built SQL
// from user input.

import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { todayOf } from "./db.ts";

export type OrderStatus = "awaiting_shipment" | "in_transit" | "delivered" | "cancelled";

export interface SearchFilters {
  order_id?: string;
  customer?: string;
  carrier?: string;
  status?: OrderStatus;
  late?: "delivered_late" | "shipped_late" | "overdue" | "any";
  promised_from?: string;
  promised_to?: string;
  limit?: number;
}

const ORDER_COLUMNS = `id, customer, dest_city || ', ' || dest_state AS destination, order_date, ship_by, shipped_at,
  promised_delivery, delivered_at, status, carrier, tracking, cartons, weight_lb, value_usd,
  shipped_late, delivered_late, overdue, days_late`;

export function searchOrders(db: DatabaseSync, f: SearchFilters) {
  const where: string[] = [];
  const params: SQLInputValue[] = [];
  if (f.order_id) {
    where.push("id = ?");
    params.push(f.order_id.trim().toUpperCase());
  }
  if (f.customer) {
    where.push("customer LIKE ?");
    params.push(`%${f.customer.trim()}%`);
  }
  if (f.carrier) {
    where.push("carrier LIKE ?");
    params.push(`%${f.carrier.trim()}%`);
  }
  if (f.status) {
    where.push("status = ?");
    params.push(f.status);
  }
  if (f.late === "delivered_late") where.push("delivered_late = 1");
  if (f.late === "shipped_late") where.push("shipped_late = 1");
  if (f.late === "overdue") where.push("overdue = 1");
  if (f.late === "any") where.push("(delivered_late = 1 OR shipped_late = 1 OR overdue = 1)");
  if (f.promised_from) {
    where.push("promised_delivery >= ?");
    params.push(f.promised_from);
  }
  if (f.promised_to) {
    where.push("promised_delivery <= ?");
    params.push(f.promised_to);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const limit = Math.min(Math.max(f.limit ?? 25, 1), 100);
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM order_view ${clause}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(`SELECT ${ORDER_COLUMNS} FROM order_view ${clause} ORDER BY promised_delivery DESC, id DESC LIMIT ${limit}`)
    .all(...params);
  return { today: todayOf(db), total_matches: total, returned: rows.length, orders: rows };
}

export function getOrder(db: DatabaseSync, orderId: string) {
  const id = orderId.trim().toUpperCase();
  const order = db.prepare(`SELECT ${ORDER_COLUMNS} FROM order_view WHERE id = ?`).get(id);
  if (!order) return null;
  const tasks = db.prepare("SELECT id, title, assignee, due_date, status, created_at, created_by FROM tasks WHERE order_id = ? ORDER BY id").all(id);
  const notes = db.prepare("SELECT id, body, created_at, created_by FROM notes WHERE order_id = ? ORDER BY id").all(id);
  return { today: todayOf(db), order, tasks, notes };
}

export type GroupBy = "carrier" | "customer" | "week";

// On-time performance for orders promised inside a date range.
export function lateReport(db: DatabaseSync, from: string, to: string, groupBy: GroupBy) {
  const key =
    groupBy === "carrier" ? "carrier" :
    groupBy === "customer" ? "customer" :
    // Monday of the promised week, e.g. 2026-12-14
    "date(promised_delivery, '-' || ((CAST(strftime('%w', promised_delivery) AS INTEGER) + 6) % 7) || ' days')";
  const rows = db
    .prepare(
      `SELECT ${key} AS grp,
         COUNT(*) AS orders,
         SUM(status = 'delivered') AS delivered,
         SUM(delivered_late) AS delivered_late,
         SUM(overdue) AS overdue_open,
         SUM(shipped_late) AS shipped_late,
         ROUND(100.0 * SUM(status = 'delivered' AND delivered_late = 0) / NULLIF(SUM(status = 'delivered'), 0), 1) AS on_time_pct,
         ROUND(AVG(CASE WHEN delivered_late = 1 THEN days_late END), 1) AS avg_days_late_when_late
       FROM order_view
       WHERE status != 'cancelled' AND promised_delivery BETWEEN ? AND ?
       GROUP BY grp
       ORDER BY ${groupBy === "week" ? "grp" : "on_time_pct ASC, orders DESC"}`,
    )
    .all(from, to);
  const totals = db
    .prepare(
      `SELECT COUNT(*) AS orders, SUM(delivered_late) AS delivered_late, SUM(overdue) AS overdue_open, SUM(shipped_late) AS shipped_late,
         ROUND(100.0 * SUM(status = 'delivered' AND delivered_late = 0) / NULLIF(SUM(status = 'delivered'), 0), 1) AS on_time_pct
       FROM order_view WHERE status != 'cancelled' AND promised_delivery BETWEEN ? AND ?`,
    )
    .get(from, to);
  return { today: todayOf(db), from, to, group_by: groupBy, totals, rows };
}

export function customerSummary(db: DatabaseSync, name: string) {
  const matches = db.prepare("SELECT id, name, city, state FROM customers WHERE name LIKE ? ORDER BY name").all(`%${name.trim()}%`) as {
    id: number; name: string; city: string; state: string;
  }[];
  if (matches.length !== 1) return { today: todayOf(db), matches: matches.map((m) => m.name) };
  const c = matches[0];
  const stats = db
    .prepare(
      `SELECT COUNT(*) AS orders, ROUND(SUM(value_usd), 2) AS total_value_usd,
         SUM(status IN ('awaiting_shipment','in_transit')) AS open_orders,
         SUM(overdue) AS overdue_open,
         ROUND(100.0 * SUM(status = 'delivered' AND delivered_late = 0) / NULLIF(SUM(status = 'delivered'), 0), 1) AS on_time_pct,
         MAX(order_date) AS last_order
       FROM order_view WHERE customer_id = ? AND status != 'cancelled'`,
    )
    .get(c.id);
  const carriers = db
    .prepare(`SELECT carrier, COUNT(*) AS orders, SUM(delivered_late) AS delivered_late FROM order_view
              WHERE customer_id = ? AND status != 'cancelled' GROUP BY carrier ORDER BY orders DESC`)
    .all(c.id);
  const openTasks = db
    .prepare(`SELECT t.id, t.order_id, t.title, t.assignee, t.due_date FROM tasks t JOIN orders o ON o.id = t.order_id
              WHERE o.customer_id = ? AND t.status = 'open' ORDER BY t.due_date`)
    .all(c.id);
  return { today: todayOf(db), customer: c, stats, carriers, open_tasks: openTasks };
}

export function listOpenTasks(db: DatabaseSync, assignee?: string) {
  const rows = assignee
    ? db.prepare(`SELECT t.id, t.order_id, v.customer, t.title, t.assignee, t.due_date, t.created_by FROM tasks t
                  JOIN order_view v ON v.id = t.order_id WHERE t.status = 'open' AND t.assignee LIKE ? ORDER BY t.due_date, t.id`).all(`%${assignee}%`)
    : db.prepare(`SELECT t.id, t.order_id, v.customer, t.title, t.assignee, t.due_date, t.created_by FROM tasks t
                  JOIN order_view v ON v.id = t.order_id WHERE t.status = 'open' ORDER BY t.due_date, t.id`).all();
  return { today: todayOf(db), open_tasks: rows };
}

export function orderExists(db: DatabaseSync, orderId: string): boolean {
  return !!db.prepare("SELECT 1 FROM orders WHERE id = ?").get(orderId.trim().toUpperCase());
}

export function createTask(db: DatabaseSync, t: { order_id: string; title: string; due_date: string; assignee?: string }, by: string) {
  const res = db
    .prepare("INSERT INTO tasks (order_id, title, assignee, due_date, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)")
    .run(t.order_id.trim().toUpperCase(), t.title.trim(), t.assignee?.trim() || null, t.due_date, new Date().toISOString(), by);
  return { task_id: Number(res.lastInsertRowid) };
}

export function addNote(db: DatabaseSync, n: { order_id: string; body: string }, by: string) {
  const res = db
    .prepare("INSERT INTO notes (order_id, body, created_at, created_by) VALUES (?, ?, ?, ?)")
    .run(n.order_id.trim().toUpperCase(), n.body.trim(), new Date().toISOString(), by);
  return { note_id: Number(res.lastInsertRowid) };
}

export function logCall(db: DatabaseSync, tool: string, args: unknown, outcome: string, ms: number) {
  db.prepare("INSERT INTO audit_log (at, tool, args, outcome, ms) VALUES (?, ?, ?, ?, ?)").run(
    new Date().toISOString(), tool, JSON.stringify(args ?? {}), outcome, Math.round(ms),
  );
}

export function recentAudit(db: DatabaseSync, limit = 50) {
  return db.prepare("SELECT at, tool, args, outcome, ms FROM audit_log ORDER BY id DESC LIMIT ?").all(limit);
}
