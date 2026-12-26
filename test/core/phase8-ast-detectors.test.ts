import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectApiBreakingChanges } from "../../src/detectors/apiContract";
import { detectDeniedLicenses, detectDependencies, isSpdxExpressionDenied } from "../../src/detectors/dependencies";
import { detectDestructiveMigrations } from "../../src/detectors/migrations";
import { detectSymbolScope } from "../../src/detectors/symbolScope";
import type { Contract } from "../../src/contract/schema";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

describe("Phase 8.2 — Unified AST Fabric & Upgraded Detectors", () => {
  it("enforces symbol_scope across Go/Rust/Python triple-quotes, !negations, and arrow object bodies", () => {
    const goContract: Contract = {
      name: "go-sym",
      intent: "Only edit Compute",
      scope: { modify: ["pkg/**", "!pkg/ignored.go"], read_only: [], modify_symbols: ["Compute"] },
      forbid: [],
      allow_exceptions: false
    };
    const goFindings = detectSymbolScope([
      {
        status: "M",
        file: "pkg/math.go",
        afterContent: "package pkg\nfunc Compute() int {\n  return 1\n}\nfunc Secret() int {\n  return 2\n}\n",
        additions: [{ kind: "add", text: "  return 2", newLine: 6 }],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "pkg/ignored.go",
        afterContent: "package pkg\nfunc Secret() int {\n  return 3\n}\n",
        additions: [{ kind: "add", text: "  return 3", newLine: 3 }],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], goContract);
    expect(goFindings.map((f) => f.file)).toEqual(["pkg/math.go"]);
    expect(goFindings[0].message).toContain("Secret");

    const tsContract: Contract = {
      name: "ts-arrow",
      intent: "Only edit keep",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: ["keep"] },
      forbid: [],
      allow_exceptions: false
    };
    const tsFindings = detectSymbolScope([
      {
        status: "M",
        file: "src/obj.ts",
        afterContent: "export const make = (x: number) => ({\n  a: x,\n  b: x + 1\n});\n",
        additions: [{ kind: "add", text: "  b: x + 1", newLine: 3 }],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], tsContract);
    expect(tsFindings[0].message).toContain("make");

    const pyContract: Contract = {
      name: "py-triple",
      intent: "Only edit foo",
      scope: { modify: ["app/**"], read_only: [], modify_symbols: ["foo"] },
      forbid: [],
      allow_exceptions: false
    };
    const pyFindings = detectSymbolScope([
      {
        status: "M",
        file: "app/mod.py",
        afterContent: "def foo():\n    x = \"\"\"\ndef fake():\n    pass\n\"\"\"\n    return x\n",
        additions: [{ kind: "add", text: "    return x", newLine: 6 }],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], pyContract);
    expect(pyFindings).toEqual([]);
  });

  it("detects TS re-export/default/class removals, OpenAPI JSON required fields, GraphQL nullability, Proto enums, and Go exports", async () => {
    const contract: Contract = {
      name: "api",
      intent: "API guard",
      scope: { modify: ["**/*"], read_only: [], modify_symbols: [] },
      forbid: ["api_breaking_changes"],
      allow_exceptions: false
    };
    const findings = await detectApiBreakingChanges([
      {
        status: "M",
        file: "src/index.ts",
        beforeContent: "export { alpha } from './a';\nexport default class Svc { public run() {} private helper() {} }\n",
        afterContent: "export default class Svc { private helper() {} }\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "openapi.json",
        beforeContent: JSON.stringify({ paths: { "/users": { post: { requestBody: { content: { "application/json": { schema: { required: ["email"] } } } }, responses: { "201": {}, "400": {} } } } } }),
        afterContent: JSON.stringify({ paths: { "/users": { post: { requestBody: { content: { "application/json": { schema: { required: ["email", "phone"] } } } }, responses: { "201": {} } } } } }),
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "schema.graphql",
        beforeContent: "type User { id: String }\nenum Role { ADMIN USER }\n",
        afterContent: "type User { id: String! }\nenum Role { ADMIN }\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "service.proto",
        beforeContent: "enum Status { UNKNOWN = 0; ACTIVE = 1; }\n",
        afterContent: "enum Status { UNKNOWN = 0; }\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "pkg/api.go",
        beforeContent: "package pkg\nfunc Handle() {}\nfunc internal() {}\n",
        afterContent: "package pkg\nfunc internal() {}\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], contract);

    const rules = findings.map((f) => `${f.file}:${f.rule}:${f.evidence}`);
    expect(rules.some((r) => r.includes("src/index.ts:breaking_export_removed:reexport alpha"))).toBe(true);
    expect(rules.some((r) => r.includes("src/index.ts:breaking_member_removed:default.run"))).toBe(true);
    expect(rules.some((r) => r.includes("openapi.json:openapi_required_field_added"))).toBe(true);
    expect(rules.some((r) => r.includes("openapi.json:openapi_response_removed"))).toBe(true);
    expect(rules.some((r) => r.includes("schema.graphql:graphql_nullability_tightened"))).toBe(true);
    expect(rules.some((r) => r.includes("schema.graphql:graphql_breaking_change:Role.USER"))).toBe(true);
    expect(rules.some((r) => r.includes("service.proto:proto_breaking_change:enum_value:Status.ACTIVE"))).toBe(true);
    expect(rules.some((r) => r.includes("pkg/api.go:breaking_export_removed:Handle"))).toBe(true);
  });

  it("parses multiline SQL statements, ignores block comments, and detects Prisma & Django destructive migrations", () => {
    const contract: Contract = {
      name: "mig",
      intent: "Migration safety",
      scope: { modify: ["**/*"], read_only: [], modify_symbols: [] },
      forbid: ["destructive_migrations"],
      allow_exceptions: false
    };
    const findings = detectDestructiveMigrations([
      {
        status: "A",
        file: "migrations/001.sql",
        beforeContent: "",
        afterContent: "/* DROP TABLE ignored_comment; */\nDROP\n  TABLE users;\nDELETE FROM sessions;\n-- down\n",
        additions: [
          { kind: "add", text: "DROP", newLine: 2 },
          { kind: "add", text: "DELETE FROM sessions;", newLine: 4 }
        ],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "prisma/schema.prisma",
        beforeContent: "model User {\n  id Int @id\n  email String\n}\n",
        afterContent: "model User {\n  id Int @id\n  orgId Int\n}\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "A",
        file: "app/migrations/0002.py",
        afterContent: "migrations.DeleteModel(name='Legacy')\n",
        additions: [{ kind: "add", text: "migrations.DeleteModel(name='Legacy')", newLine: 1 }],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], contract);

    expect(findings.some((f) => f.evidence.includes("ignored_comment"))).toBe(false);
    expect(findings.some((f) => f.file === "migrations/001.sql" && f.rule === "migration_drop_table")).toBe(true);
    expect(findings.some((f) => f.file === "migrations/001.sql" && f.rule === "migration_delete_without_where")).toBe(true);
    expect(findings.some((f) => f.file === "prisma/schema.prisma" && f.rule === "migration_drop_column")).toBe(true);
    expect(findings.some((f) => f.file === "prisma/schema.prisma" && f.rule === "migration_required_field_added")).toBe(true);
    expect(findings.some((f) => f.file === "app/migrations/0002.py" && f.rule === "migration_drop_table")).toBe(true);
  });

  it("evaluates SPDX offline, finds pnpm licenses, parses Gradle catalog/Maven props, and flags lockfiles in policy mode", async () => {
    const denied = new Set(["GPL-3.0-ONLY", "AGPL-3.0-ONLY"]);
    expect(isSpdxExpressionDenied("MIT OR GPL-3.0-only", denied)).toBe(false);
    expect(isSpdxExpressionDenied("MIT AND GPL-3.0-only", denied)).toBe(true);
    expect(isSpdxExpressionDenied("GPL-3.0-only OR AGPL-3.0-only", denied)).toBe(true);

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-p8-pnpm-"));
    tempDirs.push(root);
    await fs.mkdir(path.join(root, "node_modules", ".pnpm", "bad-pkg@1.0.0", "node_modules", "bad-pkg"), { recursive: true });
    await fs.writeFile(
      path.join(root, "node_modules", ".pnpm", "bad-pkg@1.0.0", "node_modules", "bad-pkg", "package.json"),
      JSON.stringify({ name: "bad-pkg", license: "MIT AND GPL-3.0-only" }),
      "utf8"
    );

    const licContract: Contract = {
      name: "lic",
      intent: "License",
      scope: { modify: ["**/*"], read_only: [], modify_symbols: [] },
      forbid: [],
      allow_exceptions: false,
      dependencies: { mode: "policy", denied_licenses: ["GPL-3.0-only"] }
    };
    const licFindings = await detectDeniedLicenses(root, [{
      status: "M",
      file: "package.json",
      beforeContent: '{"dependencies":{}}',
      afterContent: '{"dependencies":{"bad-pkg":"1.0.0"}}',
      additions: [{ kind: "add", text: '"bad-pkg":"1.0.0"', newLine: 1 }],
      deletions: [],
      hunks: [],
      binary: false
    }], licContract);
    expect(licFindings).toHaveLength(1);
    expect(licFindings[0].rule).toBe("denied_license");

    const depFindings = detectDependencies([
      {
        status: "M",
        file: "gradle/libs.versions.toml",
        beforeContent: "[versions]\nktor = \"2.0.0\"\n[libraries]\nktor-core = { module = \"io.ktor:ktor-core\", version.ref = \"ktor\" }\n",
        afterContent: "[versions]\nktor = \"2.0.0\"\nevil = \"1.0.0\"\n[libraries]\nktor-core = { module = \"io.ktor:ktor-core\", version.ref = \"ktor\" }\nevil-lib = { module = \"com.evil:evil\", version.ref = \"evil\" }\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      },
      {
        status: "M",
        file: "package-lock.json",
        beforeContent: "{}",
        afterContent: "{\"lockfileVersion\":3}",
        additions: [{ kind: "add", text: "{\"lockfileVersion\":3}", newLine: 1 }],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], {
      ...licContract,
      dependencies: { mode: "policy", banned_packages: ["com.evil:evil"] }
    });
    expect(depFindings.some((f) => f.rule === "banned_dependency")).toBe(true);
    expect(depFindings.some((f) => f.rule === "lockfile_changed")).toBe(true);
  });
});
