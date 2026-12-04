/**
 * AGE-6145: with OPENCODEX_UNIX_SOCKET set, `ocx start` serves only on that unix socket and opens no
 * TCP listener, so companies sharing one loopback cannot reach each other's OCX. These cases start a
 * real server (as server-startup-codex-off.test.ts does) and prove the bind, the stale-socket rules,
 * the path rules and the refusal beside the TCP-only loopback listener.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { connect } from "node:net";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { startServer, waitForFailedStartRollback } from "../../src/server";
import { createClaudeInterceptLifecycle } from "../../src/server/index/claude-intercept-lifecycle";
import { directLocalHttpFetch } from "../../src/server/direct-local-http";
import { isConnectionRefused } from "../../src/server/proxy-liveness";
import { ensureManagementClaudeIntercept } from "../../src/server/management/claude-intercept-routes";
import {
  assertPrivateSocketParent, selfFetch, serveOnUnixSocket, UNIX_SOCKET_ENV, unixSocketOnlyPath,
} from "../../src/server/index/unix-socket-only";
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

  test("refuses a socket parent with group or other bits, a symlinked parent, or one owned by another user", async () => {
    saveConfig(baseConfig);
    const loose = join(dir, "loose");
    mkdirSync(loose);
    chmodSync(loose, 0o770);
    process.env[UNIX_SOCKET_ENV] = join(loose, "ocx.sock");
    expect(String(await startRefused())).toContain("no group or other access");
    expect(existsSync(join(loose, "ocx.sock"))).toBe(false);

    const real = join(dir, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(dir, "link");
    symlinkSync(real, link);
    process.env[UNIX_SOCKET_ENV] = join(link, "ocx.sock");
    expect(String(await startRefused())).toContain("not a symlink");
    expect(existsSync(join(real, "ocx.sock"))).toBe(false);

    process.env[UNIX_SOCKET_ENV] = join(dir, "missing", "ocx.sock");
    expect(String(await startRefused())).toContain("parent directory is not usable");

    // The uid check is simulated: a private directory that another user owns.
    const owned = { isSymbolicLink: () => false, isDirectory: () => true, uid: 4242, mode: 0o40700 };
    expect(() => assertPrivateSocketParent(join(dir, "x.sock"), { lstat: () => owned, uid: 1000 })).toThrow("not owned by this user");
    expect(() => assertPrivateSocketParent(join(dir, "x.sock"), { lstat: () => owned, uid: 4242 })).not.toThrow();
    expect(() => assertPrivateSocketParent(join(dir, "x.sock"))).not.toThrow();
  });

  test("the socket is created 0600 by the bind itself, whatever the process umask, and the umask is restored", () => {
    const path = join(dir, "umask.sock");
    const priorUmask = process.umask(0);
    let modeAtBind = -1;
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      server = serveOnUnixSocket(path, unix => {
        const bound = Bun.serve({ fetch: () => new Response("ok"), unix });
        modeAtBind = lstatSync(path).mode & 0o777; // before the chmod that follows the bind
        return bound;
      });
      expect(modeAtBind).toBe(0o600);
      expect(process.umask()).toBe(0);
    } finally {
      process.umask(priorUmask);
      void server?.stop(true);
    }
  });

  test("selfFetch reaches the server over the socket and sends nothing to the TCP label port", async () => {
    const path = join(dir, "ocx.sock");
    saveConfig({ ...baseConfig, port: 0 });
    process.env[UNIX_SOCKET_ENV] = path;
    // Another company's process listening on the shared loopback label port.
    let decoyHits = 0;
    const decoy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { decoyHits++; return new Response("decoy"); } });
    const server = startServer(decoy.port!);
    try {
      const viaSelf = await selfFetch(`http://127.0.0.1:${decoy.port}/healthz?x=1`, { headers: { "x-opencodex-api-key": "admin-secret" } });
      expect(viaSelf.status).toBe(200);
      expect(await viaSelf.text()).not.toBe("decoy");
      expect((await directLocalHttpFetch(`http://127.0.0.1:${decoy.port}/healthz`)).status).toBe(200);
      expect(decoyHits).toBe(0);
    } finally {
      await server.stop(true);
      await decoy.stop(true);
    }
  });

  test("a missing socket reads as nothing listening, like a free TCP port", async () => {
    process.env[UNIX_SOCKET_ENV] = join(dir, "absent.sock");
    const error = await directLocalHttpFetch("http://127.0.0.1:48734/healthz").then(() => null, caught => caught);
    expect(isConnectionRefused(error)).toBe(true);
  });

  test("with the env unset selfFetch is plain fetch to the URL", async () => {
    delete process.env[UNIX_SOCKET_ENV];
    const seen: string[] = [];
    const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => { seen.push(new URL(req.url).pathname + new URL(req.url).search); return new Response("tcp"); } });
    try {
      const res = await selfFetch(`http://127.0.0.1:${target.port}/api/x?y=2`);
      expect(await res.text()).toBe("tcp");
      expect(seen).toEqual(["/api/x?y=2"]);
    } finally { await target.stop(true); }
  });

  test("runtime Claude intercept ensure() refuses in unix mode and opens nothing", async () => {
    process.env[UNIX_SOCKET_ENV] = join(dir, "ocx.sock");
    const live = { ...baseConfig, claudeCode: { enabled: true, intercept: { port: 48735 } } } as any;
    const lifecycle = createClaudeInterceptLifecycle();
    let binds = 0;
    lifecycle.start({ config: live, publicPort: 48735, requestedPort: 48735, configDir: home, dispatch: async () => new Response(),
      startProxy: async () => { binds++; throw new Error("must not bind"); } });
    try {
      expect(await lifecycle.ensure()).toEqual({ ok: false, reason: "unix_socket_only" });
      expect(binds).toBe(0);
      expect(await tcpRefused(48735)).toBe(true);
      expect(await tcpRefused(48835)).toBe(true);
      // The management route refuses before it consults the lifecycle or any injected state.
      let routed = 0;
      const outcome = await ensureManagementClaudeIntercept({ config: live, deps: { ensureClaudeIntercept: async () => { routed++; return { ok: false, reason: "failed" }; } } } as any);
      expect(outcome).toEqual({ ok: false, reason: "unix_socket_only" });
      expect(routed).toBe(0);
    } finally { await lifecycle.stop(); }
  });
});
