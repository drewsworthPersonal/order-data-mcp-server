// Two-step confirmation for write tools. The first call returns a preview and a
// short token tied to the exact arguments. The write only happens when the same
// arguments come back with that token, once, within the time limit. A model can
// not skip the preview, and a changed argument needs a new preview.

import { createHash, randomBytes } from "node:crypto";

const TTL_MS = 10 * 60 * 1000;

function fingerprint(tool: string, args: Record<string, unknown>): string {
  const clean = Object.fromEntries(
    Object.entries(args)
      .filter(([k, v]) => k !== "confirm_token" && v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256").update(tool + JSON.stringify(clean)).digest("hex");
}

export class ConfirmGate {
  private pending = new Map<string, { fp: string; expires: number }>();
  private now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  issue(tool: string, args: Record<string, unknown>): string {
    this.sweep();
    const raw = randomBytes(4).toString("hex").toUpperCase();
    const token = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    this.pending.set(token, { fp: fingerprint(tool, args), expires: this.now() + TTL_MS });
    return token;
  }

  // Returns null when the token is good (and uses it up), or the reason it is not.
  redeem(tool: string, args: Record<string, unknown>, token: string): string | null {
    this.sweep();
    const entry = this.pending.get(token.trim().toUpperCase());
    if (!entry) return "That confirmation token is unknown, already used or expired. Call the tool again without confirm_token to get a new preview.";
    if (entry.fp !== fingerprint(tool, args)) return "The arguments changed since the preview. Call again without confirm_token to preview the new version.";
    this.pending.delete(token.trim().toUpperCase());
    return null;
  }

  private sweep() {
    const t = this.now();
    for (const [k, v] of this.pending) if (v.expires < t) this.pending.delete(k);
  }
}
