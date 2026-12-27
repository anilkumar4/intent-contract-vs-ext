import fs from "node:fs/promises";
import path from "node:path";
import type * as ts from "typescript";
import type { VirtualTreeFs } from "../../git/virtualTree";
import { toRepoPath } from "../../util/paths";
import { loadTypeScriptApi } from "../../util/typescriptLoader";
import { JS_EXTENSIONS, RUST_EXTENSIONS } from "./types";

export async function resolveImportForFile(
  root: string,
  sourcePath: string,
  specifier: string,
  fallbackSpecifier: string | undefined,
  compilerOptions: ts.CompilerOptions,
  goModule: string | undefined,
  typescript: typeof import("typescript"),
  virtualFs?: VirtualTreeFs
): Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const extension = path.extname(sourcePath).toLowerCase();
  if (JS_EXTENSIONS.has(extension)) return resolveJs(root, sourcePath, specifier, compilerOptions, typescript, virtualFs);
  if (extension === ".py") return resolvePython(root, sourcePath, specifier, fallbackSpecifier, virtualFs);
  if (extension === ".go") return resolveGo(root, sourcePath, specifier, goModule, virtualFs);
  if (RUST_EXTENSIONS.has(extension)) return resolveRust(root, sourcePath, specifier, virtualFs);
  return resolveJvmOrCsharp(root, sourcePath, specifier, virtualFs);
}

export async function loadArchResolutionContext(root: string): Promise<{
  typescript: typeof import("typescript");
  compilerOptions: ts.CompilerOptions;
  goModule: string | undefined;
}> {
  const typescript = await loadTypeScriptApi();
  return {
    typescript,
    compilerOptions: await loadCompilerOptions(root, typescript),
    goModule: await loadGoModule(root)
  };
}

export async function loadCompilerOptions(root: string, api: typeof import("typescript"), virtualFs?: VirtualTreeFs): Promise<ts.CompilerOptions> {
  const fileExists = virtualFs ? (f: string) => virtualFs.fileExists(f) : api.sys.fileExists;
  const readFile = virtualFs ? (f: string) => virtualFs.readTextSync(f) : api.sys.readFile;
  const file = api.findConfigFile(root, fileExists, "tsconfig.json");
  if (!file) return { moduleResolution: api.ModuleResolutionKind.NodeNext, module: api.ModuleKind.NodeNext, allowJs: true, resolveJsonModule: true };
  const read = api.readConfigFile(file, readFile);
  if (read.error) return { moduleResolution: api.ModuleResolutionKind.NodeNext, module: api.ModuleKind.NodeNext, allowJs: true, resolveJsonModule: true };
  const host: ts.ParseConfigHost = virtualFs
    ? {
      useCaseSensitiveFileNames: api.sys.useCaseSensitiveFileNames,
      fileExists: (f) => virtualFs.fileExists(f),
      readFile: (f) => virtualFs.readTextSync(f),
      readDirectory: (dir) => virtualFs.readDirectory(dir)
    }
    : api.sys;
  const parsed = api.parseJsonConfigFileContent(read.config, host, path.dirname(file));
  const mergedOptions: ts.CompilerOptions = { ...parsed.options };
  const references = Array.isArray((read.config as { references?: unknown }).references)
    ? (read.config as { references: Array<{ path?: string }> }).references
    : [];
  if (references.length > 0) {
    const mergedPaths: Record<string, string[]> = { ...(mergedOptions.paths ?? {}) };
    for (const ref of references) {
      if (!ref?.path) continue;
      const refBase = path.resolve(path.dirname(file), ref.path);
      const refConfig = refBase.endsWith(".json") ? refBase : path.join(refBase, "tsconfig.json");
      if (!fileExists(refConfig)) continue;
      const refRead = api.readConfigFile(refConfig, readFile);
      if (refRead.error) continue;
      const refParsed = api.parseJsonConfigFileContent(refRead.config, host, path.dirname(refConfig));
      for (const [alias, targets] of Object.entries(refParsed.options.paths ?? {})) {
        if (!mergedPaths[alias]) {
          const refDir = path.relative(path.dirname(file), refParsed.options.baseUrl ?? path.dirname(refConfig)).replace(/\\/g, "/");
          mergedPaths[alias] = targets.map((t) => (refDir && refDir !== "." ? path.posix.join(refDir, t) : t));
        }
      }
    }
    if (Object.keys(mergedPaths).length > 0) {
      mergedOptions.paths = mergedPaths;
      mergedOptions.baseUrl ??= path.dirname(file);
    }
  }
  return mergedOptions;
}

export async function loadGoModule(root: string, virtualFs?: VirtualTreeFs): Promise<string | undefined> {
  const readLocal = async (rel: string): Promise<string> =>
    virtualFs
      ? (virtualFs.readTextSync(path.join(root, rel)) ?? "")
      : fs.readFile(path.join(root, rel), "utf8").catch(() => "");
  const goMod = await readLocal("go.mod");
  const rootMod = /^\s*module\s+([^\s]+)\s*$/m.exec(goMod)?.[1];
  if (rootMod) return rootMod;
  const goWork = await readLocal("go.work");
  if (!goWork) return undefined;
  const firstUse = /^\s*(?:use\s+)?(\.\/[^\s)]+)\s*$/m.exec(goWork)?.[1];
  if (!firstUse) return undefined;
  const subGoMod = await readLocal(path.posix.join(firstUse.replace(/^\.\//, ""), "go.mod"));
  return /^\s*module\s+([^\s]+)\s*$/m.exec(subGoMod)?.[1];
}

async function resolveRust(root: string, sourcePath: string, specifier: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const sourceDir = path.dirname(path.resolve(root, sourcePath));
  let base: string;
  let segments: string[];
  if (specifier.startsWith("crate::")) {
    base = await findNearestCargoSrc(root, sourceDir, virtualFs);
    segments = specifier.slice("crate::".length).split("::").filter(Boolean);
  } else if (specifier.startsWith("super::")) {
    base = path.dirname(sourceDir);
    segments = specifier.slice("super::".length).split("::").filter(Boolean);
  } else if (specifier.startsWith("self::")) {
    base = sourceDir;
    segments = specifier.slice("self::".length).split("::").filter(Boolean);
  } else {
    return { internal: false };
  }
  for (let len = segments.length; len >= 1; len -= 1) {
    const partial = path.join(base, ...segments.slice(0, len));
    for (const candidate of [`${partial}.rs`, path.join(partial, "mod.rs")]) {
      if (await isFile(candidate, virtualFs)) {
        return { targetPath: toRepoPath(path.relative(root, candidate)), internal: true };
      }
    }
  }
  return { internal: false };
}

async function findNearestCargoSrc(repoRoot: string, startDir: string, virtualFs?: VirtualTreeFs): Promise<string> {
  let dir = startDir;
  const resolvedRoot = path.resolve(repoRoot);
  while (dir.startsWith(resolvedRoot)) {
    if (await isFile(path.join(dir, "Cargo.toml"), virtualFs)) {
      const srcDir = path.join(dir, "src");
      if (await isDirectory(srcDir, virtualFs)) return srcDir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(resolvedRoot, "src");
}

async function resolvePython(root: string, sourcePath: string, specifier: string, fallbackSpecifier?: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const relative = specifier.startsWith(".");
  const candidateBases: string[] = [];
  if (relative) {
    const level = specifier.match(/^\.+/)?.[0].length ?? 1;
    let base = path.dirname(path.resolve(root, sourcePath));
    for (let index = 1; index < level; index += 1) base = path.dirname(base);
    candidateBases.push(path.resolve(base, specifier.slice(level).replace(/\./g, path.sep)));
  } else {
    const relSpec = specifier.replace(/\./g, path.sep);
    candidateBases.push(path.resolve(root, relSpec));
    const parts = sourcePath.replace(/\\/g, "/").split("/");
    for (let i = 1; i < parts.length; i++) {
      candidateBases.push(path.resolve(root, ...parts.slice(0, i), relSpec));
    }
  }
  for (const base of candidateBases) {
    for (const candidate of [base + ".py", path.join(base, "__init__.py")]) {
      if (await isFile(candidate, virtualFs)) return { targetPath: toRepoPath(path.relative(root, candidate)), internal: true };
    }
    if (await isDirectory(base, virtualFs)) {
      const file = ((await listDir(base, virtualFs)) ?? []).filter((name) => name.endsWith(".py")).sort()[0];
      if (file) return { targetPath: toRepoPath(path.relative(root, path.join(base, file))), internal: true };
    }
  }
  if (fallbackSpecifier && fallbackSpecifier !== specifier) {
    const fallback = await resolvePython(root, sourcePath, fallbackSpecifier, undefined, virtualFs);
    if (fallback.internal || fallback.issue) return fallback;
  }
  if (relative) return { internal: true, issue: "Could not resolve internal Python import " + specifier + " from " + sourcePath + "." };
  return { internal: false };
}

async function resolveJvmOrCsharp(root: string, sourcePath: string, specifier: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const relSpec = specifier.replace(/\.\*$/, "").replace(/\./g, path.sep);
  const parts = sourcePath.replace(/\\/g, "/").split("/");
  const candidateBases = [path.resolve(root, relSpec)];
  for (let i = 1; i < parts.length; i++) {
    candidateBases.push(path.resolve(root, ...parts.slice(0, i), relSpec));
  }
  for (const base of candidateBases) {
    for (const ext of [".java", ".kt", ".cs"]) {
      if (await isFile(base + ext, virtualFs)) return { targetPath: toRepoPath(path.relative(root, base + ext)), internal: true };
    }
    if (await isDirectory(base, virtualFs)) {
      const files = (await listDir(base, virtualFs)) ?? [];
      const match = files.find((name) => name.endsWith(".java") || name.endsWith(".kt") || name.endsWith(".cs"));
      if (match) return { targetPath: toRepoPath(path.relative(root, path.join(base, match))), internal: true };
    }
  }
  if (isKnownExternalNamespace(specifier, path.extname(sourcePath).toLowerCase())) return { internal: false };
  return {
    internal: true,
    issue: `Could not resolve internal import ${specifier} from ${sourcePath}.`
  };
}

function isKnownExternalNamespace(specifier: string, extension: string): boolean {
  const lower = specifier.toLowerCase();
  const prefixes = extension === ".cs"
    ? ["system", "microsoft.", "xunit.", "nunit.", "newtonsoft.", "moq.", "fluentassertions.", "serilog.", "automapper.", "dapper.", "azure.", "mediatr.", "polly.", "fluentvalidation.", "npgsql."]
    : ["java.", "javax.", "jdk.", "sun.", "kotlin.", "kotlinx.", "org.junit.", "org.testng.", "org.mockito.", "org.slf4j.", "org.apache.", "org.springframework.", "org.hibernate.", "com.google.", "com.fasterxml.", "com.squareup.", "com.amazonaws.", "io.netty.", "io.ktor.", "io.grpc.", "android.", "androidx."];
  return prefixes.some((prefix) => lower === prefix.replace(/\.$/, "") || lower.startsWith(prefix));
}

async function resolveJs(
  root: string,
  sourcePath: string,
  specifier: string,
  options: ts.CompilerOptions,
  tsApi: typeof import("typescript"),
  virtualFs?: VirtualTreeFs
): Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const host = virtualFs ? virtualFs.createModuleResolutionHost() : tsApi.sys;
  const resolved = tsApi.resolveModuleName(specifier, path.resolve(root, sourcePath), options, host).resolvedModule;
  if (resolved) {
    const relative = path.relative(root, path.resolve(resolved.resolvedFileName));
    if (!isRepoPath(relative) || relative.split(path.sep).includes("node_modules")) return { internal: false };
    return { targetPath: toRepoPath(relative), internal: true };
  }
  const alias = Object.keys(options.paths ?? {}).some((pattern) => {
    const index = pattern.indexOf("*");
    const prefix = index < 0 ? pattern : pattern.slice(0, index);
    const suffix = index < 0 ? "" : pattern.slice(index + 1);
    return specifier.startsWith(prefix) && specifier.endsWith(suffix);
  });
  const internal = specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#") || alias;
  return internal
    ? { internal: true, issue: "Could not resolve internal import " + specifier + " from " + sourcePath + "." }
    : { internal: false };
}

async function resolveGo(root: string, sourcePath: string, specifier: string, module: string | undefined, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  let relative: string;
  if (module && (specifier === module || specifier.startsWith(module + "/"))) {
    relative = specifier.slice(module.length).replace(/^\/+/, "");
  } else if (specifier.startsWith(".")) {
    relative = path.relative(root, path.resolve(root, path.dirname(sourcePath), specifier));
  } else return { internal: false };
  const directory = path.resolve(root, relative);
  const files = await listDir(directory, virtualFs);
  if (!files) return { internal: true, issue: "Could not resolve internal Go import " + specifier + " from " + sourcePath + "." };
  const file = files.filter((name) => name.endsWith(".go") && !name.endsWith("_test.go")).sort()[0];
  if (!file) return { internal: true, issue: "Go import " + specifier + " has no source file in " + toRepoPath(relative) + "." };
  return { targetPath: toRepoPath(path.relative(root, path.join(directory, file))), internal: true };
}

function isRepoPath(value: string): boolean {
  return value !== ".." && !value.startsWith(".." + path.sep) && !path.isAbsolute(value);
}
async function isFile(value: string, virtualFs?: VirtualTreeFs): Promise<boolean> {
  if (virtualFs) return virtualFs.fileExists(value);
  return fs.stat(value).then((info) => info.isFile(), () => false);
}
async function isDirectory(value: string, virtualFs?: VirtualTreeFs): Promise<boolean> {
  if (virtualFs) return virtualFs.directoryExists(value);
  return fs.stat(value).then((info) => info.isDirectory(), () => false);
}
async function listDir(value: string, virtualFs?: VirtualTreeFs): Promise<string[] | undefined> {
  if (virtualFs) return virtualFs.directoryExists(value) ? virtualFs.readDirectory(value) : undefined;
  return fs.readdir(value).catch(() => undefined);
}
