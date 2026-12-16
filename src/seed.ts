// Builds the demo order database for "Pinecrest Supply Co.", a made-up
// distributor shipping from a Memphis warehouse. Every name here is fictional.
// The generator is seeded, so every run produces the same orders.

import type { DatabaseSync } from "node:sqlite";

export const AS_OF = "2026-12-16";

const CUSTOMERS = [
  { name: "Harbor Point Hardware", city: "Portland", state: "OR", zone: 4 },
  { name: "Copperline Electrical", city: "Phoenix", state: "AZ", zone: 3 },
  { name: "Maple Row Builders", city: "Columbus", state: "OH", zone: 2 },
  { name: "Tidewater Marine Supply", city: "Norfolk", state: "VA", zone: 2 },
  { name: "Prairie Gate Farm Store", city: "Wichita", state: "KS", zone: 2 },
  { name: "Bluebonnet Plumbing", city: "Austin", state: "TX", zone: 2 },
  { name: "Granite Peak Outfitters", city: "Denver", state: "CO", zone: 3 },
  { name: "Lakeshore Facilities", city: "Chicago", state: "IL", zone: 1 },
  { name: "Sunbelt HVAC Partners", city: "Tampa", state: "FL", zone: 2 },
  { name: "Northfield Property Group", city: "Minneapolis", state: "MN", zone: 2 },
  { name: "Red Clay Contractors", city: "Atlanta", state: "GA", zone: 1 },
  { name: "Cascade Dental Labs", city: "Seattle", state: "WA", zone: 4 },
];

// lateRate: share of shipments delivered after the promised date.
const CARRIERS = [
  { name: "Ridgeline Express", mode: "parcel", lateRate: 0.03, extraDays: 0 },
  { name: "Bluewater Parcel", mode: "parcel", lateRate: 0.05, extraDays: 0 },
  { name: "Summit Freight", mode: "ltl", lateRate: 0.2, extraDays: 1 },
  { name: "Canyon Logistics", mode: "ltl", lateRate: 0.08, extraDays: 1 },
];

const ASSIGNEES = ["Dana (customer service)", "Luis (warehouse)", "Priya (carrier relations)"];

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function toDate(s: string): Date {
  return new Date(`${s}T12:00:00Z`);
}

export function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addBusinessDays(s: string, n: number): string {
  const d = toDate(s);
  let left = n;
  while (left > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) left--;
  }
  return fmt(d);
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  city TEXT NOT NULL,
  state TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  order_date TEXT NOT NULL,
  ship_by TEXT NOT NULL,
  promised_delivery TEXT NOT NULL,
  shipped_at TEXT,
  delivered_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('awaiting_shipment','in_transit','delivered','cancelled')),
  carrier TEXT NOT NULL,
  tracking TEXT,
  cartons INTEGER NOT NULL,
  weight_lb INTEGER NOT NULL,
  value_usd REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  title TEXT NOT NULL,
  assignee TEXT,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  outcome TEXT NOT NULL,
  ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS orders_promised ON orders(promised_delivery);
CREATE INDEX IF NOT EXISTS tasks_order ON tasks(order_id);

-- One row per order with the lateness flags worked out against "today".
CREATE VIEW IF NOT EXISTS order_view AS
SELECT o.*, c.name AS customer, c.city AS dest_city, c.state AS dest_state,
  CASE WHEN o.shipped_at IS NOT NULL AND o.shipped_at > o.ship_by THEN 1 ELSE 0 END AS shipped_late,
  CASE WHEN o.delivered_at IS NOT NULL AND o.delivered_at > o.promised_delivery THEN 1 ELSE 0 END AS delivered_late,
  CASE WHEN o.status IN ('awaiting_shipment','in_transit')
        AND o.promised_delivery < (SELECT value FROM meta WHERE key = 'today') THEN 1 ELSE 0 END AS overdue,
  CASE WHEN o.delivered_at IS NOT NULL
       THEN CAST(julianday(o.delivered_at) - julianday(o.promised_delivery) AS INTEGER)
       ELSE NULL END AS days_late
FROM orders o JOIN customers c ON c.id = o.customer_id;
`;

export function seed(db: DatabaseSync, asOf = AS_OF): { orders: number } {
  db.exec(SCHEMA);
  const existing = db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number };
  if (existing.n > 0) return { orders: existing.n };

  const rand = mulberry32(20261216);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];

  db.exec("BEGIN");
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('today', ?)").run(asOf);
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('company', 'Pinecrest Supply Co.')").run();

  const insCustomer = db.prepare("INSERT INTO customers (id, name, city, state) VALUES (?, ?, ?, ?)");
  CUSTOMERS.forEach((c, i) => insCustomer.run(i + 1, c.name, c.city, c.state));

  const insOrder = db.prepare(`INSERT INTO orders (id, customer_id, order_date, ship_by, promised_delivery,
    shipped_at, delivered_at, status, carrier, tracking, cartons, weight_lb, value_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  let n = 24001;
  for (let d = toDate("2026-10-01"); fmt(d) < asOf; d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.getUTCDay();
    if (day === 0 || day === 6) continue;
    const orderDate = fmt(d);
    const count = 3 + Math.floor(rand() * 4);
    for (let k = 0; k < count; k++) {
      const custIdx = Math.floor(rand() * CUSTOMERS.length);
      const cust = CUSTOMERS[custIdx];
      const cartons = 1 + Math.floor(rand() * 40);
      const ltl = cartons > 18;
      const carrier = pick(CARRIERS.filter((c) => (ltl ? c.mode === "ltl" : c.mode === "parcel")));
      const weight = cartons * (8 + Math.floor(rand() * 30));
      const value = Math.round(cartons * (45 + rand() * 260) * 100) / 100;

      const shipBy = addBusinessDays(orderDate, 1);
      const transit = cust.zone + carrier.extraDays;
      const promised = addBusinessDays(shipBy, transit);

      const cancelled = rand() < 0.03;
      const warehouseSlip = rand() < 0.06 ? 1 + Math.floor(rand() * 2) : 0;
      let carrierSlip = rand() < carrier.lateRate ? 1 + Math.floor(rand() * 3) : 0;
      // December story for the demo: Summit Freight has a backlog at its Memphis
      // terminal, so some recent shipments are stuck past their promised date.
      if (carrier.name === "Summit Freight" && orderDate >= "2026-12-01" && rand() < 0.6) carrierSlip += 4;
      const shippedAt = addBusinessDays(shipBy, warehouseSlip);
      const deliveredAt = addBusinessDays(shippedAt, transit + carrierSlip);

      let status: string;
      let shipped: string | null = null;
      let delivered: string | null = null;
      if (cancelled) status = "cancelled";
      else if (shippedAt > asOf) status = "awaiting_shipment";
      else if (deliveredAt > asOf) {
        status = "in_transit";
        shipped = shippedAt;
      } else {
        status = "delivered";
        shipped = shippedAt;
        delivered = deliveredAt;
      }
      const id = `PC-${n++}`;
      const tracking = shipped ? `${carrier.name.slice(0, 3).toUpperCase()}${Math.floor(rand() * 1e9).toString().padStart(9, "0")}` : null;
      insOrder.run(id, custIdx + 1, orderDate, shipBy, promised, shipped, delivered, status, carrier.name, tracking, cartons, weight, value);
    }
  }

  // A few follow-ups the team already opened, so the task list is not empty.
  const lateOpen = db.prepare(`SELECT id FROM order_view WHERE delivered_late = 1 ORDER BY promised_delivery DESC LIMIT 4`).all() as { id: string }[];
  const insTask = db.prepare(`INSERT INTO tasks (order_id, title, assignee, due_date, status, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, 'seed')`);
  lateOpen.forEach((o, i) => {
    insTask.run(o.id, i % 2 ? "Ask carrier for delivery exception reason" : "Call customer with updated delivery date", ASSIGNEES[i % 3], addBusinessDays(asOf, 1 + (i % 2)), i === 3 ? "done" : "open", `${asOf}T08:${10 + i}:00-06:00`);
  });
  db.exec("COMMIT");
  const total = db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number };
  return { orders: total.n };
}
