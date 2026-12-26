import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import picomatch from "picomatch";

const DEFAULT_EXCLUDED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  ".vscode-test",
  ".venv",
  "target",
  ".next",
  "vendor",
  "__pycache__",
  "bin",
  "obj"
]);

export interface ScopedWatcherOptions {
  isIgnored: (uri: vscode.Uri) => boolean;
  onEvent: () => void;
}

async function isDirectoryUri(uri: vscode.Uri): Promise<boolean> {
  if (typeof vscode.workspace.fs?.stat === "function") {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      return (stat.type & vscode.FileType.Directory) !== 0;
    } catch {
      return false;
    }
  }
  return fs.stat(uri.fsPath).then((s) => s.isDirectory(), () => false);
}

async function listTopLevelDirectories(folderUri: vscode.Uri): Promise<string[]> {
  if (typeof vscode.workspace.fs?.readDirectory === "function") {
    try {
      const entries = await vscode.workspace.fs.readDirectory(folderUri);
      return entries
        .filter(([, type]) => (type & vscode.FileType.Directory) !== 0)
        .map(([name]) => name);
    } catch {
      return [];
    }
  }
  return fs.readdir(folderUri.fsPath, { withFileTypes: true })
    .then((entries) => entries.filter((e) => e.isDirectory()).map((e) => e.name), () => []);
}

/**
 * Creates OS-level scoped file watchers per workspace folder that skip heavy
 * ignored directories and `files.watcherExclude`, using `vscode.workspace.fs`
 * when available for full VS Code host compatibility.
 */
export function createScopedWorkspaceWatcher(options: ScopedWatcherOptions): vscode.Disposable {
  const disposables: vscode.Disposable[] = [];
  const dirWatchers = new Map<string, vscode.Disposable>();
  const folderWatchers = new Map<string, vscode.Disposable[]>();

  const attachDirWatcher = (folder: vscode.WorkspaceFolder, entryName: string): void => {
    const key = `${folder.uri.fsPath}::${entryName}`;
    if (dirWatchers.has(key) || isExcludedTopLevel(folder, entryName)) return;
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, `${entryName}/**/*`));
    const fire = (uri: vscode.Uri): void => {
      if (isExcludedNestedPath(folder, uri) || options.isIgnored(uri)) return;
      options.onEvent();
    };
    dirWatchers.set(
      key,
      vscode.Disposable.from(
        watcher,
        watcher.onDidCreate(fire),
        watcher.onDidChange(fire),
        watcher.onDidDelete(fire)
      )
    );
  };

  const attachFolder = (folder: vscode.WorkspaceFolder): void => {
    if (folderWatchers.has(folder.uri.fsPath)) return;
    const rootWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, "*"));
    const onRootCreate = (uri: vscode.Uri): void => {
      const name = path.basename(uri.fsPath);
      void isDirectoryUri(uri).then((isDir) => {
        if (isDir) attachDirWatcher(folder, name);
      });
      if (!options.isIgnored(uri)) options.onEvent();
    };
    const onRootChangeOrDelete = (uri: vscode.Uri): void => {
      if (!options.isIgnored(uri)) options.onEvent();
    };
    folderWatchers.set(folder.uri.fsPath, [
      rootWatcher,
      rootWatcher.onDidCreate(onRootCreate),
      rootWatcher.onDidChange(onRootChangeOrDelete),
      rootWatcher.onDidDelete(onRootChangeOrDelete)
    ]);

    void listTopLevelDirectories(folder.uri).then((dirs) => {
      for (const name of dirs) attachDirWatcher(folder, name);
    });
  };

  const detachFolder = (folderPath: string): void => {
    const locals = folderWatchers.get(folderPath);
    if (locals) {
      for (const d of locals) d.dispose();
      folderWatchers.delete(folderPath);
    }
    const prefix = `${folderPath}::`;
    for (const [key, disposable] of dirWatchers) {
      if (key.startsWith(prefix)) {
        disposable.dispose();
        dirWatchers.delete(key);
      }
    }
  };

  for (const folder of vscode.workspace.workspaceFolders ?? []) attachFolder(folder);
  disposables.push(
    vscode.workspace.onDidChangeWorkspaceFolders((event) => {
      for (const removed of event.removed) detachFolder(removed.uri.fsPath);
      for (const added of event.added) attachFolder(added);
    })
  );

  return {
    dispose(): void {
      for (const d of disposables) d.dispose();
      for (const folderPath of [...folderWatchers.keys()]) detachFolder(folderPath);
    }
  };
}

export function isExcludedNestedPath(folder: vscode.WorkspaceFolder, uri: vscode.Uri): boolean {
  const rel = path.relative(folder.uri.fsPath, uri.fsPath).replace(/\\/g, "/");
  if (!rel || rel === ".." || rel.startsWith("../")) return false;
  return rel.split("/").some((segment) => DEFAULT_EXCLUDED_DIRS.has(segment));
}

export function isExcludedTopLevel(folder: vscode.WorkspaceFolder, name: string): boolean {
  if (DEFAULT_EXCLUDED_DIRS.has(name)) return true;
  const watcherExclude = vscode.workspace
    .getConfiguration("files", folder.uri)
    .get<Record<string, boolean>>("watcherExclude", {});
  for (const [pattern, enabled] of Object.entries(watcherExclude)) {
    if (!enabled) continue;
    const normalized = pattern.replace(/\\/g, "/");
    if (
      picomatch.isMatch(name, normalized, { dot: true }) ||
      picomatch.isMatch(`${name}/`, normalized, { dot: true }) ||
      picomatch.isMatch(`${name}/file`, normalized, { dot: true })
    ) {
      return true;
    }
  }
  return false;
}
