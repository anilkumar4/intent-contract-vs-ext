import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";

export type WorkspaceTool = "pnpm" | "npm" | "nx" | "turbo" | "go" | "cargo";

export interface DetectedWorkspace {
  tool: WorkspaceTool;
  configFile: string;
  packageGlobs: string[];
}

export async function detectMonorepoWorkspaces(root: string): Promise<DetectedWorkspace[]> {
  const results: DetectedWorkspace[] = [];

  // pnpm-workspace.yaml
  const pnpmRaw = await readIfExists(path.join(root, "pnpm-workspace.yaml"));
  if (pnpmRaw) {
    const globs = [...pnpmRaw.matchAll(/^\s*-\s*['"]?([^'"#\r\n]+?)['"]?\s*$/gm)].map((m) => m[1].trim()).filter(Boolean);
    results.push({ tool: "pnpm", configFile: "pnpm-workspace.yaml", packageGlobs: globs });
  }

  // package.json#workspaces
  const pkgRaw = await readIfExists(path.join(root, "package.json"));
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { workspaces?: string[] | { packages?: string[] } };
      const globs = Array.isArray(pkg.workspaces)
        ? pkg.workspaces
        : Array.isArray(pkg.workspaces?.packages)
          ? pkg.workspaces.packages
          : [];
      if (globs.length > 0) {
        results.push({ tool: "npm", configFile: "package.json", packageGlobs: globs });
      }
    } catch {
      // ignore invalid JSON
    }
  }

  // nx.json
  if (await exists(path.join(root, "nx.json"))) {
    results.push({ tool: "nx", configFile: "nx.json", packageGlobs: ["packages/**", "apps/**", "libs/**"] });
  }

  // turbo.json
  if (await exists(path.join(root, "turbo.json"))) {
    results.push({ tool: "turbo", configFile: "turbo.json", packageGlobs: ["packages/**", "apps/**"] });
  }

  // go.work
  const goWorkRaw = await readIfExists(path.join(root, "go.work"));
  if (goWorkRaw) {
    const globs = [...goWorkRaw.matchAll(/^\s*(?:use\s+)?(\.\/[^\s)]+)\s*$/gm)]
      .map((m) => m[1].replace(/^\.\//, "").replace(/\/?$/, "/**"));
    results.push({ tool: "go", configFile: "go.work", packageGlobs: globs });
  }

  // Cargo.toml [workspace]
  const cargoRaw = await readIfExists(path.join(root, "Cargo.toml"));
  if (cargoRaw && /^\s*\[workspace\]\s*$/m.test(cargoRaw)) {
    const membersBlock = /\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/.exec(cargoRaw)?.[1] ?? "";
    const globs = [...membersBlock.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    results.push({ tool: "cargo", configFile: "Cargo.toml", packageGlobs: globs });
  }

  return results;
}

/**
 * Resolves candidate nested `<package>/.intent/policy.{yaml,yml}` paths for a task contract
 * living inside a detected monorepo workspace package.
 */
export async function findPackagePolicyCandidates(root: string, contractRelativePath: string): Promise<string[]> {
  const normalized = contractRelativePath.replace(/\\/g, "/");
  const marker = "/.intent/";
  const idx = normalized.indexOf(marker);
  if (idx <= 0) return [];
  const packageDir = normalized.slice(0, idx);
  const workspaces = await detectMonorepoWorkspaces(root);
  if (workspaces.length === 0) return [];
  const matchesWorkspace = workspaces.some((ws) =>
    ws.packageGlobs.some((glob) => {
      const cleaned = glob.replace(/\\/g, "/").replace(/\/+$/, "");
      return picomatch.isMatch(packageDir, cleaned, { dot: true })
        || picomatch.isMatch(`${packageDir}/`, cleaned, { dot: true });
    })
  );
  if (!matchesWorkspace) return [];
  return [
    `${packageDir}/.intent/policy.yaml`,
    `${packageDir}/.intent/policy.yml`
  ];
}

async function readIfExists(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
