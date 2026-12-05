import { readFileSync } from "node:fs";

import { isRecord } from "../../src/types.js";

/**
 * npm packages that run outside the project lockfile — command-line tools started through
 * `vp dlx` and browser bundles loaded from the npm CDN — are pinned once, in package.json
 * `toolDependencies`. Commands and generators resolve their versions here instead of repeating
 * them, and Renovate updates the same entries.
 */
export type ToolDependencies = ReadonlyMap<string, string>;

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;

export function parseToolDependencies(manifest: unknown): ToolDependencies {
  const declared = isRecord(manifest) ? manifest.toolDependencies : undefined;
  if (!isRecord(declared)) throw new Error("package.json must declare a toolDependencies object");
  const pins = new Map<string, string>();
  for (const [name, version] of Object.entries(declared)) {
    if (typeof version !== "string" || !EXACT_VERSION.test(version))
      throw new Error(`toolDependencies.${name} must be an exact version, not a range or tag`);
    pins.set(name, version);
  }
  return pins;
}

export function readToolDependencies(): ToolDependencies {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
  );
  return parseToolDependencies(manifest);
}

/** Returns `<name>@<version>` for a package pinned in package.json `toolDependencies`. */
export function pinnedToolSpec(name: string, pins: ToolDependencies = readToolDependencies()) {
  const version = pins.get(name);
  if (!version) throw new Error(`${name} is not pinned in package.json toolDependencies`);
  return `${name}@${version}`;
}

/**
 * Translates `[-p <package>]... <package|command> [args...]` into `vp dlx` arguments with every
 * package at its pinned version. Each `-p` package must be pinned. The first positional argument
 * is pinned when it names a pinned package; otherwise it is a command supplied by the `-p`
 * packages, which therefore must be present, so nothing unpinned is ever downloaded. Later
 * arguments belong to the tool and pass through unchanged.
 */
export function resolvePinnedDlxArguments(
  argv: readonly string[],
  pins: ToolDependencies = readToolDependencies(),
): string[] {
  const resolved: string[] = [];
  let index = 0;
  while (argv[index] === "-p" || argv[index] === "--package") {
    const name = argv[index + 1];
    if (!name) throw new Error(`${argv[index]} requires a package name`);
    resolved.push("-p", pinnedToolSpec(name, pins));
    index += 2;
  }
  const command = argv[index];
  if (!command) throw new Error("a pinned package or the command of a -p package is required");
  if (pins.has(command)) resolved.push(pinnedToolSpec(command, pins));
  else if (resolved.length > 0) resolved.push(command);
  else throw new Error(`${command} is not pinned in package.json toolDependencies`);
  return [...resolved, ...argv.slice(index + 1)];
}
