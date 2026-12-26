import { parse as parseYaml } from "yaml";
import { makeFinding } from "../finding";
import type { Finding } from "../types";

interface OpenApiOperationSnapshot {
  requiredParams: Set<string>;
  requiredBodyFields: Set<string>;
  responseCodes: Set<string>;
}

export function compareOpenApi(file: string, before: string, after: string): Finding[] {
  const beforeOps = extractOpenApiOperations(before);
  const afterOps = extractOpenApiOperations(after);
  const findings: Finding[] = [];
  for (const [op, prev] of beforeOps) {
    const next = afterOps.get(op);
    if (!next) {
      findings.push(makeFinding(
        "api_contract", file, "openapi_endpoint_removed", op, "error",
        `OpenAPI breaking change: endpoint "${op}" was removed.`,
        1,
        "Keep the endpoint for backward compatibility or deprecate it under a new API version.",
        `openapi:${op}`
      ));
      continue;
    }
    for (const param of next.requiredParams) {
      if (!prev.requiredParams.has(param)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_required_param_added", `${op} param ${param}`, "error",
          `OpenAPI breaking change: endpoint "${op}" added required parameter "${param}".`,
          1,
          `Make parameter "${param}" optional or ship it under a new API version.`,
          `openapi_req_param:${op}:${param}`
        ));
      }
    }
    for (const field of next.requiredBodyFields) {
      if (!prev.requiredBodyFields.has(field)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_required_field_added", `${op} field ${field}`, "error",
          `OpenAPI breaking change: endpoint "${op}" added required request field "${field}".`,
          1,
          `Keep request field "${field}" optional or introduce a new API version.`,
          `openapi_req_field:${op}:${field}`
        ));
      }
    }
    for (const code of prev.responseCodes) {
      if (!next.responseCodes.has(code)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_response_removed", `${op} ${code}`, "error",
          `OpenAPI breaking change: endpoint "${op}" removed response status code ${code}.`,
          1,
          `Restore response status code ${code} or bump the API version.`,
          `openapi_resp:${op}:${code}`
        ));
      }
    }
  }
  return findings;
}

function extractOpenApiOperations(source: string): Map<string, OpenApiOperationSnapshot> {
  const ops = new Map<string, OpenApiOperationSnapshot>();
  try {
    const parsed = (source.trimStart().startsWith("{") ? JSON.parse(source) : parseYaml(source)) as {
      paths?: Record<string, Record<string, {
        parameters?: Array<{ name?: string; required?: boolean }>;
        requestBody?: { content?: Record<string, { schema?: { required?: string[] } }> };
        responses?: Record<string, unknown>;
      }>>;
    } | null;
    if (!parsed || typeof parsed !== "object" || !parsed.paths) return ops;
    const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
    for (const [route, item] of Object.entries(parsed.paths)) {
      if (!item || typeof item !== "object") continue;
      for (const [method, spec] of Object.entries(item)) {
        if (!methods.has(method.toLowerCase())) continue;
        const requiredParams = new Set<string>();
        for (const p of spec?.parameters ?? []) {
          if (p?.required && p.name) requiredParams.add(p.name);
        }
        const requiredBodyFields = new Set<string>();
        for (const media of Object.values(spec?.requestBody?.content ?? {})) {
          for (const field of media?.schema?.required ?? []) {
            if (typeof field === "string") requiredBodyFields.add(field);
          }
        }
        const responseCodes = new Set<string>(Object.keys(spec?.responses ?? {}));
        ops.set(`${method.toUpperCase()} ${route}`, { requiredParams, requiredBodyFields, responseCodes });
      }
    }
  } catch {
    return ops;
  }
  return ops;
}

export function compareGraphql(file: string, before: string, after: string): Finding[] {
  const beforeFields = extractGraphqlFields(before);
  const afterFields = extractGraphqlFields(after);
  const findings: Finding[] = [];
  for (const [entry, prevType] of beforeFields) {
    const nextType = afterFields.get(entry);
    if (nextType === undefined) {
      findings.push(makeFinding(
        "api_contract", file, "graphql_breaking_change", entry, "error",
        `GraphQL breaking change: "${entry}" was removed.`,
        1,
        "Restore the field/type/enum value or mark it @deprecated instead of removing it.",
        `graphql:${entry}`
      ));
    } else if (prevType && nextType && !prevType.endsWith("!") && nextType.endsWith("!")) {
      findings.push(makeFinding(
        "api_contract", file, "graphql_nullability_tightened", `${entry}: ${prevType} -> ${nextType}`, "error",
        `GraphQL breaking change: "${entry}" became non-null (${prevType} → ${nextType}).`,
        1,
        "Preserve nullable type compatibility or introduce a new field.",
        `graphql_null:${entry}`
      ));
    }
  }
  return findings;
}

function extractGraphqlFields(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const typeRegex = /\b(?:type|input|interface)\s+([A-Za-z_]\w*)[^{]*\{([^}]*)\}/g;
  for (const match of source.matchAll(typeRegex)) {
    const typeName = match[1];
    entries.set(typeName, "");
    for (const line of match[2].split(/\r?\n/)) {
      const cleaned = line.replace(/#.*$/, "").trim();
      const fieldMatch = /^([A-Za-z_]\w*)(?:\([^)]*\))?\s*:\s*([A-Za-z0-9_[\]!]+)/.exec(cleaned);
      if (fieldMatch) entries.set(`${typeName}.${fieldMatch[1]}`, fieldMatch[2]);
    }
  }
  const enumRegex = /\benum\s+([A-Za-z_]\w*)[^{]*\{([^}]*)\}/g;
  for (const match of source.matchAll(enumRegex)) {
    const enumName = match[1];
    entries.set(enumName, "");
    for (const rawLine of match[2].split(/\r?\n/)) {
      const cleaned = rawLine.replace(/#.*$/, "").trim();
      for (const token of cleaned.split(/\s+/)) {
        if (token.startsWith("@")) break;
        if (token && /^[A-Z0-9_]+$/i.test(token)) entries.set(`${enumName}.${token}`, "");
      }
    }
  }
  return entries;
}

export function compareProto(file: string, before: string, after: string): Finding[] {
  const beforeEntries = extractProtoEntries(before);
  const afterEntries = extractProtoEntries(after);
  const findings: Finding[] = [];
  for (const [key, value] of beforeEntries) {
    const nextValue = afterEntries.get(key);
    if (!nextValue) {
      findings.push(makeFinding(
        "api_contract", file, "proto_breaking_change", key, "error",
        `Protobuf breaking change: "${key}" was removed.`,
        1,
        "Keep the message/RPC/enum/field or reserve the field number/name instead of deleting it.",
        `proto:${key}`
      ));
    } else if (nextValue !== value) {
      findings.push(makeFinding(
        "api_contract", file, "proto_field_tag_changed", `${key}: ${value} -> ${nextValue}`, "error",
        `Protobuf breaking change: "${key}" changed tag/number (${value} → ${nextValue}).`,
        1,
        "Preserve existing protobuf wire field/enum numbers.",
        `proto_tag:${key}`
      ));
    }
  }
  return findings;
}

function extractProtoEntries(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const blockRegex = /\b(message|service|enum)\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const match of source.matchAll(blockRegex)) {
    const kind = match[1];
    const name = match[2];
    entries.set(`${kind}:${name}`, name);
    if (kind === "service") {
      for (const rpc of match[3].matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/g)) {
        entries.set(`rpc:${name}.${rpc[1]}`, rpc[1]);
      }
    } else if (kind === "enum") {
      for (const ev of match[3].matchAll(/\b([A-Za-z_]\w*)\s*=\s*(-?\d+)\s*;/g)) {
        entries.set(`enum_value:${name}.${ev[1]}`, ev[2]);
      }
    } else {
      for (const field of match[3].matchAll(/\b([A-Za-z_]\w*)\s*=\s*(\d+)\s*;/g)) {
        entries.set(`field:${name}.${field[1]}`, field[2]);
      }
    }
  }
  return entries;
}
