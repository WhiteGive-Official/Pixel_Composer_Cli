import fs from "node:fs";
import { PNG } from "pngjs";
import type { DecodedAsset } from "./nodes/types.ts";
import { PathBoundaryError, resolveSafeReadPath } from "./security.ts";

export const ASSET_LIMITS = {
  maxWidth: 1024,
  maxHeight: 1024,
  maxPixels: 1_048_576,
  maxFileBytes: 16 * 1024 * 1024,
} as const;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export class AssetLoadError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Asset error: ${issues.join("; ")}`);
    this.name = "AssetLoadError";
    this.issues = [...issues];
  }
}

export function decodePngFile(
  rawPath: string,
  baseDir: string,
  location: string,
  workRoot?: string,
  cache?: Map<string, DecodedAsset>,
): { readonly resolvedPath: string; readonly asset: DecodedAsset } {
  let resolvedPath: string;
  try {
    resolvedPath = resolveSafeReadPath(rawPath, baseDir, workRoot);
  } catch (err) {
    const detail = err instanceof PathBoundaryError ? err.message : String(err);
    throw new AssetLoadError([`${location}: ${detail}`]);
  }

  const existing = cache?.get(resolvedPath);
  if (existing) {
    return { resolvedPath, asset: existing };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new AssetLoadError([
      `${location}: missing or unreadable PNG "${rawPath}" (${detail})`,
    ]);
  }

  if (!stat.isFile()) {
    throw new AssetLoadError([
      `${location}: path "${rawPath}" is not a regular file`,
    ]);
  }
  if (stat.size > ASSET_LIMITS.maxFileBytes) {
    throw new AssetLoadError([
      `${location}: PNG file "${rawPath}" (${stat.size} bytes) exceeds limit ${ASSET_LIMITS.maxFileBytes}`,
    ]);
  }

  let buffer: Buffer;
  try {
    buffer = fs.readFileSync(resolvedPath);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new AssetLoadError([
      `${location}: failed to read PNG "${rawPath}" (${detail})`,
    ]);
  }

  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new AssetLoadError([
      `${location}: file "${rawPath}" is not a valid PNG image`,
    ]);
  }

  let decoded: PNG;
  try {
    decoded = PNG.sync.read(buffer);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new AssetLoadError([
      `${location}: corrupt or unsupported PNG "${rawPath}" (${detail})`,
    ]);
  }

  if (
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width > ASSET_LIMITS.maxWidth ||
    decoded.height > ASSET_LIMITS.maxHeight ||
    decoded.width * decoded.height > ASSET_LIMITS.maxPixels
  ) {
    throw new AssetLoadError([
      `${location}: PNG "${rawPath}" dimensions ${decoded.width}x${decoded.height} exceed limits (${ASSET_LIMITS.maxWidth}x${ASSET_LIMITS.maxHeight}, ${ASSET_LIMITS.maxPixels} px)`,
    ]);
  }

  const asset: DecodedAsset = Object.freeze({
    width: decoded.width,
    height: decoded.height,
    data: new Uint8Array(decoded.data),
  });

  cache?.set(resolvedPath, asset);
  return { resolvedPath, asset };
}
