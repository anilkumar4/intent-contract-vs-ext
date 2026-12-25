export interface GitIndexEntry {
  path: string;
  mode: string;
  objectId: string;
  mtimeMs: number;
  fileSize: number;
  stage: number;
}

export interface ParsedGitIndex {
  version: number;
  entries: GitIndexEntry[];
}

const VALID_MODES = new Set([0o100644, 0o100755, 0o120000, 0o160000]);

/**
 * Lightweight parser for Git binary index format (DIRC v2 and v3, SHA-1).
 * Returns undefined for unsupported versions (e.g. v4 prefix compression),
 * SHA-256 repositories, or malformed buffers so callers can safely fall back.
 */
export function parseGitIndex(buffer: Buffer): ParsedGitIndex | undefined {
  if (buffer.length < 12) return undefined;
  if (buffer.subarray(0, 4).toString("ascii") !== "DIRC") return undefined;
  const version = buffer.readUInt32BE(4);
  if (version !== 2 && version !== 3) return undefined;
  const count = buffer.readUInt32BE(8);
  const entries: GitIndexEntry[] = [];
  let offset = 12;

  for (let i = 0; i < count; i += 1) {
    const entryStart = offset;
    if (entryStart + 62 > buffer.length) return undefined;

    const mtimeSec = buffer.readUInt32BE(entryStart + 8);
    const mtimeNsec = buffer.readUInt32BE(entryStart + 12);
    const modeNum = buffer.readUInt32BE(entryStart + 24);
    if (!VALID_MODES.has(modeNum)) return undefined;
    const fileSize = buffer.readUInt32BE(entryStart + 36);
    const objectId = buffer.subarray(entryStart + 40, entryStart + 60).toString("hex");
    const flags = buffer.readUInt16BE(entryStart + 60);
    const extended = version === 3 && (flags & 0x4000) !== 0;
    const stage = (flags >> 12) & 0x3;
    const nameLen = flags & 0x0fff;

    const pathStart = entryStart + (extended ? 64 : 62);
    if (pathStart >= buffer.length) return undefined;

    let pathEnd: number;
    if (nameLen < 0x0fff) {
      pathEnd = pathStart + nameLen;
      if (pathEnd >= buffer.length || buffer[pathEnd] !== 0) return undefined;
    } else {
      pathEnd = buffer.indexOf(0, pathStart);
      if (pathEnd < 0) return undefined;
    }

    const entryPath = buffer.subarray(pathStart, pathEnd).toString("utf8");
    const mode = modeNum.toString(8).padStart(6, "0");
    const mtimeMs = mtimeSec * 1000 + Math.floor(mtimeNsec / 1_000_000);
    entries.push({ path: entryPath, mode, objectId, mtimeMs, fileSize, stage });

    const entryLen = pathEnd + 1 - entryStart;
    offset = entryStart + Math.ceil(entryLen / 8) * 8;
  }

  return { version, entries };
}

/**
 * Selects tracked index entries whose cached mtime sits within the racy window
 * of the index file's own modification time (or have zero/uncached mtime).
 */
export function findRacyIndexEntries(
  parsed: ParsedGitIndex,
  indexMtimeMs: number,
  windowMs = 2000
): GitIndexEntry[] {
  const cutoff = indexMtimeMs - windowMs;
  return parsed.entries.filter((entry) =>
    entry.stage === 0 &&
    entry.mode !== "160000" && // skip gitlinks/submodules
    (entry.mtimeMs === 0 || entry.mtimeMs >= cutoff)
  );
}
