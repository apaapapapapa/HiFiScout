import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vite-plus/test";
import {
  parseToolDependencies,
  pinnedToolSpec,
  readToolDependencies,
  resolvePinnedDlxArguments,
} from "../scripts/lib/tool-dependencies.js";

const pins = parseToolDependencies({
  toolDependencies: {
    "@redocly/cli": "2.87.0",
    "dependency-cruiser": "18.9.0",
    "semantic-release": "25.0.9",
    typescript: "6.0.3",
  },
});

test("tool dependency pins must be exact versions", () => {
  assert.equal(
    parseToolDependencies({ toolDependencies: { tool: "1.2.3-rc.1" } }).get("tool"),
    "1.2.3-rc.1",
  );
  assert.throws(() => parseToolDependencies({}), /must declare a toolDependencies object/u);
  for (const version of ["^1.2.3", "1.2", "latest", 1])
    assert.throws(
      () => parseToolDependencies({ toolDependencies: { tool: version } }),
      /toolDependencies\.tool must be an exact version/u,
    );
});

test("pinned dlx arguments add pinned versions and pass tool arguments through", () => {
  assert.deepEqual(
    resolvePinnedDlxArguments(["-p", "typescript", "dependency-cruiser", "src", "-p", "x"], pins),
    ["-p", "typescript@6.0.3", "dependency-cruiser@18.9.0", "src", "-p", "x"],
  );
  assert.deepEqual(
    resolvePinnedDlxArguments(["--package", "@redocly/cli", "redocly", "lint"], pins),
    ["-p", "@redocly/cli@2.87.0", "redocly", "lint"],
  );
  assert.deepEqual(resolvePinnedDlxArguments(["semantic-release"], pins), [
    "semantic-release@25.0.9",
  ]);
});

test("pinned dlx never downloads an unpinned package", () => {
  assert.throws(() => resolvePinnedDlxArguments(["unpinned"], pins), /unpinned is not pinned/u);
  assert.throws(
    () => resolvePinnedDlxArguments(["-p", "unpinned", "x"], pins),
    /unpinned is not pinned/u,
  );
  assert.throws(() => resolvePinnedDlxArguments(["-p"], pins), /-p requires a package name/u);
  assert.throws(
    () => resolvePinnedDlxArguments(["-p", "typescript"], pins),
    /command of a -p package/u,
  );
  assert.throws(() => pinnedToolSpec("unpinned", pins), /unpinned is not pinned/u);
});

test("every pinned dlx command in package.json scripts resolves against toolDependencies", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as {
    scripts: Record<string, string>;
  };
  const projectPins = readToolDependencies();
  const invocations = Object.values(manifest.scripts).flatMap((script) =>
    script
      .split("&&")
      .map((command) => command.trim().split(/\s+/u))
      .filter((words) => words.includes("scripts/pinned-dlx.ts"))
      .map((words) => words.slice(words.indexOf("scripts/pinned-dlx.ts") + 1)),
  );
  assert.ok(invocations.length > 0);
  for (const argv of invocations)
    assert.doesNotThrow(() => resolvePinnedDlxArguments(argv, projectPins), argv.join(" "));
});
