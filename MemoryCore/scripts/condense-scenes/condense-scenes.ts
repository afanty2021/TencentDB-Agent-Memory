#!/usr/bin/env -S npx tsx
/**
 * One-shot condensation of oversized scene files (2026-11-29 L2 chunking, D7).
 *
 *   npx tsx scripts/condense-scenes/condense-scenes.ts --help
 *
 * Everything lives in ./lib.ts (tested from __tests__/scripts/); this file only
 * wires the process: arguments in, exit code out.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

import { main } from "./lib.js";

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`condense-scenes: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
