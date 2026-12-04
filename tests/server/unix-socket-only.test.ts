/**
 * AGE-6145: with OPENCODEX_UNIX_SOCKET set, `ocx start` serves only on that unix socket and opens no
 * TCP listener, so companies sharing one loopback cannot reach each other's OCX. These cases start a
 * real server (as server-startup-codex-off.test.ts does) and prove the bind, the stale-socket rules,
 * the path rules and the refusal beside the TCP-only loopback listener.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync, lstatSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer, waitForFailedStartRollback } from "../../src/server";
import { UNIX_SOCKET_ENV, unixSocketOnlyPath } from "../../src/server/index/unix-socket-only";
import { installIsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const baseConfig = {
  providers: { fixture: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", allowPrivateNetwork: true } },
  defaultProvider: "fixture", port: 0, hostname: "127.0.0.1",
  clientIntegrations: { codex: false }, checkForUpdates: false,
  syncResumeHistory: false, claudeCode: { intercept: { enabled: false } },
} as const;

let home: string;
let dir: string;
let codex: ReturnType<typeof installIsolatedCodexHome>;
let priorHome: string | undefined;
let priorSocket: string | undefined;

beforeEach(() => {
  priorHome = process.env.OPENCODEX_HOME;
  priorSocket = process.env[UNIX_SOCKET_ENV];
  home = mkdtempSync(join(tmpdir(), "ocx-unix-only-"));
  dir = mkdtempSync(join(tmpdir(), "ocx-sock-"));
  codex = installIsolatedCodexHome("ocx-unix-only-client-");
  process.env.OPENCODEX_HOME = home;
});

afterEach(() => {
  codex.restore();
  if (priorHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = priorHome;
  if (priorSocket === undefined) delete process.env[UNIX_SOCKET_ENV]; else process.env[UNIX_SOCKET_ENV] = priorSocket;
  removeTreeWithRetry(home);
  removeTreeWithRetry(dir);
});

/** A refused start must leave nothing to clean up; wait for any rollback the failed start began. */
async function startRefused(): Promise<unknown> {
  try { startServer(0); } catch (error) { await waitForFailedStartRollback(error); return error; }
  throw new Error("startServer was expected to refuse");
}

const tcpRefused = (port: number): Promise<boolean> => new Promise(resolve => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); resolve(false); });
  socket.once("error", () => resolve(true));
});

describe("unix-socket-only serving", () => {
  test("binds the unix path, answers /healthz there, and opens no TCP listener", async () => {
    const label = 48731;
    const path = join(dir, "ocx.sock");
    saveConfig({ ...baseConfig, port: label });
    process.env[UNIX_SOCKET_ENV] = path;
    const server = startServer(label);
    try {
      expect(server.port).toBeUndefined();
      expect(lstatSync(path).isSocket()).toBe(true);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      const res = await fetch("http://localhost/healthz", { unix: path });
      expect(res.status).toBe(200);
      expect(await tcpRefused(label)).toBe(true);
    } finally {
      await server.stop(true);
    }
  });

  test("a stale socket file is replaced and a regular file or symlink is refused", async () => {
    const path = join(dir, "ocx.sock");
    saveConfig(baseConfig);
    process.env[UNIX_SOCKET_ENV] = path;
    // A dead process leaves a socket file behind: bind in a child that exits without unlinking.
    const bind = spawnSync("python3", ["-c", "import socket,sys;socket.socket(socket.AF_UNIX).bind(sys.argv[1])", path]);
    expect(bind.status).toBe(0);
    expect(lstatSync(path).isSocket()).toBe(true);
    const server = startServer(0);
    try {
      expect((await fetch("http://localhost/healthz", { unix: path })).status).toBe(200);
    } finally {
      await server.stop(true);
    }

    for (const make of [
      (p: string) => writeFileSync(p, "keep me"),
      (p: string) => symlinkSync(join(dir, "elsewhere"), p),
    ]) {
      const blocked = join(dir, `blocked-${Math.random().toString(36).slice(2)}.sock`);
      make(blocked);
      process.env[UNIX_SOCKET_ENV] = blocked;
      expect(String(await startRefused())).toContain("not a socket");
      expect(existsSync(blocked) || lstatSync(blocked).isSymbolicLink()).toBe(true);
    }
  });

  test("a relative or over-long path is refused before any bind", async () => {
    saveConfig(baseConfig);
    process.env[UNIX_SOCKET_ENV] = "relative/ocx.sock";
    expect(String(await startRefused())).toContain("absolute");
    const tooLong = join(dir, "x".repeat(110));
    process.env[UNIX_SOCKET_ENV] = tooLong;
    expect(String(await startRefused())).toContain("at most 104 bytes");
    expect(existsSync(tooLong)).toBe(false);
    expect(unixSocketOnlyPath({ [UNIX_SOCKET_ENV]: "" })).toBeUndefined();
  });

  test("refuses to start beside the unauthenticated loopback listener, binding nothing", async () => {
    const path = join(dir, "ocx.sock");
    saveConfig({ ...baseConfig, unauthenticatedLoopbackListener: { enabled: true, port: 48732 } });
    process.env[UNIX_SOCKET_ENV] = path;
    expect(String(await startRefused())).toContain("unauthenticatedLoopbackListener");
    expect(existsSync(path)).toBe(false);
    expect(await tcpRefused(48732)).toBe(true);
  });

  test("refuses a fixed Claude intercept port, which would open TCP, binding nothing", async () => {
    const path = join(dir, "ocx.sock");
    saveConfig({ ...baseConfig, claudeCode: { intercept: { port: 48733 } } } as any);
    process.env[UNIX_SOCKET_ENV] = path;
    expect(String(await startRefused())).toContain("claudeCode.intercept.port");
    expect(existsSync(path)).toBe(false);
    expect(await tcpRefused(48733)).toBe(true);
  });
});
