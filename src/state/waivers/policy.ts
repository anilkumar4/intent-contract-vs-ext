import type { Contract } from "../../detectors/types";
import { matchCodeownersForFile } from "./codeowners";
import { type CodeownersInput, type Waiver, type WaiverPolicyCheck, isWaiverActive } from "./types";

export function validateWaiverAgainstPolicy(
  waiver: Waiver,
  finding: { rule?: string; detector?: string; file?: string },
  contract?: Contract,
  codeowners?: CodeownersInput,
  now = Date.now()
): WaiverPolicyCheck {
  const exceptions = contract?.exceptions;
  if (!exceptions) {
    if (waiver.emergency) {
      return { allowed: false, reason: "Emergency break-glass overrides require exceptions.allow_emergency_override: true." };
    }
    return { allowed: true };
  }

  if (waiver.emergency) {
    if (!exceptions.allow_emergency_override) {
      return { allowed: false, reason: "Policy disables break-glass emergency overrides (allow_emergency_override is false)." };
    }
    if (!waiver.ticket || !waiver.ticket.trim()) {
      return { allowed: false, reason: "Break-glass emergency override requires a mandatory ticket ID." };
    }
    if (!waiver.expires_at) {
      return { allowed: false, reason: "Break-glass emergency override requires an explicit short expires_at TTL." };
    }
    const expiryMs = Date.parse(waiver.expires_at);
    const maxEmergencyHours = Math.min(24, exceptions.max_waiver_ttl_hours ?? 24);
    if (Number.isNaN(expiryMs) || expiryMs - now > maxEmergencyHours * 3600_000) {
      return { allowed: false, reason: `Break-glass emergency override TTL cannot exceed ${maxEmergencyHours} hour(s).` };
    }
    if (exceptions.require_ticket_pattern) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(exceptions.require_ticket_pattern);
      } catch {
        return { allowed: false, reason: "Policy require_ticket_pattern is an invalid regex (fail-closed)." };
      }
      if (!pattern.test(waiver.ticket.trim())) {
        return { allowed: false, reason: `Emergency ticket "${waiver.ticket}" does not match ${exceptions.require_ticket_pattern}.` };
      }
    }
    return { allowed: true };
  }

  const ruleKeys = [finding.rule, waiver.rule, finding.detector].filter((v): v is string => Boolean(v));
  const nonWaivable = new Set(exceptions.non_waivable_rules ?? []);
  const blockedRule = ruleKeys.find((key) => nonWaivable.has(key));
  if (blockedRule) {
    return { allowed: false, reason: `Rule "${blockedRule}" is marked non-waivable by policy.` };
  }

  if (exceptions.waivable_rules && exceptions.waivable_rules.length > 0) {
    const waivable = new Set(exceptions.waivable_rules);
    const matched = ruleKeys.some((key) => waivable.has(key));
    if (!matched) {
      return {
        allowed: false,
        reason: `Finding rule (${ruleKeys.join("/") || "unknown"}) is not in exceptions.waivable_rules.`
      };
    }
  }

  if (exceptions.require_ttl && !waiver.expires_at) {
    return { allowed: false, reason: "Policy requires waivers to define an expires_at TTL." };
  }

  if (exceptions.max_waiver_ttl_hours !== undefined) {
    if (!waiver.expires_at) {
      return {
        allowed: false,
        reason: `Policy limits waiver TTL to ${exceptions.max_waiver_ttl_hours}h; expires_at is required.`
      };
    }
    const expiryMs = Date.parse(waiver.expires_at);
    const grantedMs = Date.parse(waiver.timestamp);
    const maxAllowedMs = exceptions.max_waiver_ttl_hours * 3600_000;
    if (Number.isNaN(expiryMs) || (!Number.isNaN(grantedMs) && expiryMs - grantedMs > maxAllowedMs) || expiryMs - now > maxAllowedMs) {
      return {
        allowed: false,
        reason: `Waiver TTL exceeds policy maximum of ${exceptions.max_waiver_ttl_hours} hour(s).`
      };
    }
  }

  if (exceptions.require_ticket_pattern) {
    if (!waiver.ticket || !waiver.ticket.trim()) {
      return { allowed: false, reason: `Policy requires a ticket matching ${exceptions.require_ticket_pattern}.` };
    }
    let pattern: RegExp;
    try {
      pattern = new RegExp(exceptions.require_ticket_pattern);
    } catch {
      return { allowed: false, reason: "Policy require_ticket_pattern is an invalid regex (fail-closed)." };
    }
    if (!pattern.test(waiver.ticket.trim())) {
      return { allowed: false, reason: `Ticket "${waiver.ticket}" does not match required pattern ${exceptions.require_ticket_pattern}.` };
    }
  }

  if (exceptions.require_approver_codeowners) {
    if (!waiver.approver || !waiver.approver.trim()) {
      return { allowed: false, reason: "Policy requires an approver listed in CODEOWNERS." };
    }
    const normalized = waiver.approver.trim().toLowerCase().replace(/^@/, "");
    if (!codeowners) {
      return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is missing or unavailable (fail-closed)." };
    }
    if (codeowners instanceof Set) {
      if (codeowners.size === 0) {
        return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is empty (fail-closed)." };
      }
      if (!codeowners.has(normalized) && !codeowners.has(`@${normalized}`)) {
        return { allowed: false, reason: `Approver "${waiver.approver}" is not listed in CODEOWNERS.` };
      }
    } else {
      if (codeowners.length === 0) {
        return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is missing or empty (fail-closed)." };
      }
      const matchedOwners = matchCodeownersForFile(codeowners, finding.file);
      if (matchedOwners.size === 0) {
        return {
          allowed: false,
          reason: `No CODEOWNERS rule matches "${finding.file ?? "<unknown>"}" (fail-closed).`
        };
      }
      if (!matchedOwners.has(normalized) && !matchedOwners.has(`@${normalized}`)) {
        return {
          allowed: false,
          reason: `Approver "${waiver.approver}" is not an authorized CODEOWNER for "${finding.file ?? "<unknown>"}".`
        };
      }
    }
  }

  return { allowed: true };
}

export function findWaiverForFinding<T extends { id: string; legacyId?: string }>(
  finding: T,
  waivers: Map<string, Waiver>
): Waiver | undefined {
  return waivers.get(finding.id) ?? (finding.legacyId ? waivers.get(finding.legacyId) : undefined);
}

export function filterActiveFindings<T extends { id: string; legacyId?: string; rule?: string; detector?: string; file?: string }>(
  findings: T[],
  waivers: Map<string, Waiver>,
  now = Date.now(),
  contract?: Contract,
  codeowners?: CodeownersInput
): T[] {
  return findings.filter((finding) => {
    const waiver = findWaiverForFinding(finding, waivers);
    if (!waiver || !isWaiverActive(waiver, now)) return true;
    if (contract?.exceptions) {
      return !validateWaiverAgainstPolicy(waiver, finding, contract, codeowners, now).allowed;
    }
    return false;
  });
}
