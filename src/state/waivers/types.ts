import path from "node:path";

export interface Waiver {
  id: string;
  reason: string;
  timestamp: string;
  expires_at?: string;
  ticket?: string;
  approver?: string;
  rule?: string;
  source?: "local" | "pr_yaml";
  emergency?: boolean;
}

export interface CodeownerRule {
  pattern: string;
  owners: Set<string>;
}

export type CodeownersInput = Set<string> | CodeownerRule[];

export interface WaiverPolicyCheck {
  allowed: boolean;
  reason?: string;
}

export function formatEmergencyBanner(waivers: Waiver[]): string | undefined {
  const emergency = waivers.filter((w) => w.emergency);
  if (emergency.length === 0) return undefined;
  const tickets = emergency.map((w) => w.ticket ?? "missing-ticket").join(", ");
  return `[BREAK-GLASS EMERGENCY OVERRIDE ACTIVE] ${emergency.length} emergency waiver(s) applied (tickets: ${tickets}). Review and rotate immediately.`;
}

export function isWaiverActive(waiver: Waiver, now = Date.now()): boolean {
  if (!waiver.expires_at) return true;
  const expiry = Date.parse(waiver.expires_at);
  if (Number.isNaN(expiry)) return false;
  return now < expiry;
}

export function waiverPath(root: string): string {
  return path.join(root, ".intent", "waivers.json");
}

export function prWaiversDir(root: string): string {
  return path.join(root, ".intent", "waivers");
}

export function isWaiver(value: unknown): value is Waiver {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const validBase = (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.reason === "string" &&
    candidate.reason.trim().length > 0 &&
    typeof candidate.timestamp === "string" &&
    !Number.isNaN(Date.parse(candidate.timestamp))
  );
  if (!validBase) return false;
  if (candidate.expires_at !== undefined) {
    if (typeof candidate.expires_at !== "string" || Number.isNaN(Date.parse(candidate.expires_at))) {
      return false;
    }
  }
  if (candidate.ticket !== undefined && typeof candidate.ticket !== "string") return false;
  if (candidate.approver !== undefined && typeof candidate.approver !== "string") return false;
  if (candidate.rule !== undefined && typeof candidate.rule !== "string") return false;
  return true;
}

export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
