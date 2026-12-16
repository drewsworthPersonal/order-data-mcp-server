import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { seed } from "./seed.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DB = resolve(ROOT, "data", "orders.db");

// Opens the order database, creating and seeding the demo data on first use.
// Pass ":memory:" for a throwaway copy (tests do this).
export function openDb(path = process.env.ORDER_DB ?? DEFAULT_DB, today = process.env.ORDER_MCP_TODAY): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA foreign_keys = ON");
  seed(db);
  if (today) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error("ORDER_MCP_TODAY must be YYYY-MM-DD");
    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('today', ?)").run(today);
  }
  return db;
}

export function todayOf(db: DatabaseSync): string {
  return (db.prepare("SELECT value FROM meta WHERE key = 'today'").get() as { value: string }).value;
}
