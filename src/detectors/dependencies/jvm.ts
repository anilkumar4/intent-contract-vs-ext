export function parsePomXml(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const properties = new Map<string, string>();
  const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(content)?.[1] ?? "";
  for (const pm of propsBlock.matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]+?)\s*<\/\1>/g)) {
    properties.set(pm[1], pm[2]);
  }
  const managed = new Map<string, string>();
  const dmBlock = /<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/.exec(content)?.[1] ?? "";
  const resolveProp = (val: string): string => val.replace(/\$\{([^}]+)\}/g, (_, k: string) => properties.get(k) ?? `\${${k}}`);
  for (const match of dmBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(match[1])?.[1] ?? "";
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(match[1])?.[1] ?? "";
    const version = resolveProp(/<version>\s*([^<\s]+)\s*<\/version>/.exec(match[1])?.[1] ?? "*");
    if (group || artifact) {
      managed.set(`${group}:${artifact}`, version);
      result.set(`managed:${group}:${artifact}`, version);
    }
  }
  const stripped = content.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, "");
  for (const match of stripped.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const block = match[1];
    const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(block)?.[1] ?? "";
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(block)?.[1] ?? "";
    const rawVersion = /<version>\s*([^<\s]+)\s*<\/version>/.exec(block)?.[1];
    const version = rawVersion ? resolveProp(rawVersion) : (managed.get(`${group}:${artifact}`) ?? "*");
    if (group || artifact) {
      result.set(`${group}:${artifact}`, version);
    }
  }
  return result;
}

export function parseGradle(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const depRegex = /\b(?:implementation|api|testImplementation|compileOnly|runtimeOnly|classpath|ksp|kapt)\s*(?:\(|\s)\s*["']([^"':]+):([^"':]+)(?::([^"':]+))?["']/g;
  for (const match of content.matchAll(depRegex)) {
    const group = match[1];
    const artifact = match[2];
    const version = match[3] ?? "*";
    result.set(`${group}:${artifact}`, version);
  }
  return result;
}

export function parseGradleVersionCatalog(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const versions = new Map<string, string>();
  let section = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(rawLine);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (section === "versions") {
      const vm = /^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/.exec(line);
      if (vm) versions.set(vm[1], vm[2]);
    } else if (section === "libraries") {
      const moduleMatch = /\bmodule\s*=\s*["']([^"']+)["']/.exec(line) ?? /=\s*["']([^"':]+:[^"':]+):([^"']+)["']/.exec(line);
      if (!moduleMatch) continue;
      const versionRef = /\bversion\.ref\s*=\s*["']([^"']+)["']/.exec(line)?.[1];
      const versionLit = /\bversion\s*=\s*["']([^"']+)["']/.exec(line)?.[1] ?? moduleMatch[2];
      result.set(moduleMatch[1], (versionRef ? versions.get(versionRef) : undefined) ?? versionLit ?? "*");
    }
  }
  return result;
}

export function parseCsProj(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const pkgRegex = /<PackageReference\s+[^>]*Include=["']([^"']+)["'][^>]*(?:Version=["']([^"']+)["'])?/gi;
  for (const match of content.matchAll(pkgRegex)) {
    const name = match[1];
    const version = match[2] ?? "*";
    result.set(name, version);
  }
  return result;
}

export function parseGemfile(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const match = /^gem\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/.exec(line);
    if (match) {
      result.set(match[1], match[2] ?? "*");
    }
  }
  return result;
}
