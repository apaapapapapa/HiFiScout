/**
 * Runs a tool through `vp dlx` at the versions pinned in package.json `toolDependencies`, so a
 * tool's version has one definition however many commands use it.
 *
 * Usage:
 *   node --import tsx scripts/pinned-dlx.ts [-p <package>]... <package|command> [args...]
 *   node --import tsx scripts/pinned-dlx.ts --spec <package>   # prints <package>@<version>
 *
 * Packages are named without versions; see `resolvePinnedDlxArguments` for the argument rules.
 * Termination signals are forwarded so a caller's `timeout` also stops the tool.
 */
import { spawn } from "node:child_process";
import { constants } from "node:os";

import { pinnedToolSpec, resolvePinnedDlxArguments } from "./lib/tool-dependencies.js";

const argv = process.argv.slice(2);

if (argv[0] === "--spec") {
  const [, name, ...extra] = argv;
  if (!name || extra.length > 0) throw new Error("usage: pinned-dlx.ts --spec <package>");
  console.log(pinnedToolSpec(name));
} else {
  const child = spawn("vp", ["dlx", ...resolvePinnedDlxArguments(argv)], { stdio: "inherit" });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(error);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 128 + constants.signals[signal] : 1);
  });
}
