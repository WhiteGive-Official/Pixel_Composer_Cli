import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export const PROJECT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export const BUILTIN_PRESETS_DIR = path.join(PROJECT_ROOT, "presets");

export class PathBoundaryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathBoundaryError";
  }
}

export function isRemoteOrUriPath(inputPath: string): boolean {
  // Allow Windows drive letters like C:\ or C:/
  if (/^[a-zA-Z]:[\\/]/.test(inputPath)) {
    return false;
  }
  return URL_SCHEME_RE.test(inputPath);
}

function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(targetPath: string, rootDir: string): boolean {
  const t = normalizeForCompare(targetPath);
  const r = normalizeForCompare(rootDir);
  if (t === r) return true;
  const rel = path.relative(r, t);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function realpathWithNearestAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const missingParts: string[] = [];
  let cursor = abs;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingParts.length === 0
        ? real
        : path.join(real, ...missingParts.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      missingParts.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function resolveSafeReadPath(
  inputPath: string,
  baseDir: string,
  workRoot?: string,
): string {
  if (!inputPath || inputPath.includes("\0")) {
    throw new PathBoundaryError(`Invalid file path: ${JSON.stringify(inputPath)}`);
  }
  if (isRemoteOrUriPath(inputPath)) {
    throw new PathBoundaryError(
      `Remote URLs and URI schemes are not allowed: "${inputPath}"`,
    );
  }
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(baseDir, inputPath);

  if (workRoot !== undefined) {
    const realRoot = realpathWithNearestAncestor(workRoot);
    const realTarget = realpathWithNearestAncestor(candidate);
    if (!isPathInside(realTarget, realRoot)) {
      throw new PathBoundaryError(
        `Path "${inputPath}" resolves outside allowed work root`,
      );
    }
    return realTarget;
  }

  return candidate;
}

export function resolveSafeWritePath(
  inputPath: string,
  baseDir: string,
  outRoot?: string,
): string {
  if (!inputPath || inputPath.includes("\0")) {
    throw new PathBoundaryError(`Invalid output path: ${JSON.stringify(inputPath)}`);
  }
  if (isRemoteOrUriPath(inputPath)) {
    throw new PathBoundaryError(
      `Remote URLs and URI schemes are not allowed: "${inputPath}"`,
    );
  }
  const candidate = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(baseDir, inputPath);

  const realTarget = realpathWithNearestAncestor(candidate);
  const realPresets = realpathWithNearestAncestor(BUILTIN_PRESETS_DIR);
  if (isPathInside(realTarget, realPresets)) {
    throw new PathBoundaryError(
      `Refusing to write inside read-only built-in presets directory: "${inputPath}"`,
    );
  }

  if (outRoot !== undefined) {
    const realRoot = realpathWithNearestAncestor(outRoot);
    if (!isPathInside(realTarget, realRoot)) {
      throw new PathBoundaryError(
        `Output path "${inputPath}" resolves outside allowed output root`,
      );
    }
  }

  return realTarget;
}

export function rewriteRelativePath(
  rawPath: string,
  fromDir: string,
  toDir: string,
): string {
  if (!rawPath || isRemoteOrUriPath(rawPath)) {
    return rawPath;
  }
  const abs = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(fromDir, rawPath);
  const rel = path.relative(toDir, abs);
  return rel.replace(/\\/g, "/");
}
