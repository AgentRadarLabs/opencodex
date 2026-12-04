import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";

// AGE-6145: protobuf and the MCP SDK are Cursor-only and load on first Cursor use (about 15 MB per
// gateway copy otherwise). A fresh process that imports the server must not have loaded them, so an
// eager import creeping back into always-loaded code fails here.
test("importing the server loads no Cursor protobuf or MCP module", () => {
  const script = `
    await import(${JSON.stringify(new URL("../../src/server/index.ts", import.meta.url).pathname)});
    const loaded = Object.keys(require.cache).filter(k => /@bufbuild[\\\\/]protobuf|@modelcontextprotocol|adapters[\\\\/]cursor[\\\\/]gen[\\\\/]/.test(k));
    console.log(JSON.stringify(loaded));
    process.exit(0);
  `;
  const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  expect(run.status, run.stderr).toBe(0);
  const lines = run.stdout.trim().split("\n");
  expect(JSON.parse(lines[lines.length - 1]!)).toEqual([]);
}, 60_000);
