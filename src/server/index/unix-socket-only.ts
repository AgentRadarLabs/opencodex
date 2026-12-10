import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { OcxConfig } from "../../types";

/**
 * Unix-socket-only serving (AGE-6145). Several companies' OCX processes share one loopback inside
 * a Fargate task, each as its own Linux user, and OCX asks no key on a loopback bind, so a TCP
 * port would let one company call another's OCX. With this env set, `ocx start` serves ONLY on
 * this socket path and opens no TCP listener. The socket file's mode (0600) is the access control.
 */
export const UNIX_SOCKET_ENV = "OPENCODEX_UNIX_SOCKET";

/** sockaddr_un.sun_path is 104 bytes on macOS/BSD and 108 on Linux; the smaller bound is the contract. */
export const UNIX_SOCKET_PATH_MAX_BYTES = 104;

/** The configured socket path, undefined when the env is unset or empty. Throws on a path that cannot bind. */
export function unixSocketOnlyPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const path = env[UNIX_SOCKET_ENV];
  if (path === undefined || path === "") return undefined;
  if (!isAbsolute(path)) throw new Error(`${UNIX_SOCKET_ENV} must be an absolute path`);
  if (Buffer.byteLength(path) > UNIX_SOCKET_PATH_MAX_BYTES) {
    throw new Error(`${UNIX_SOCKET_ENV} must be at most ${UNIX_SOCKET_PATH_MAX_BYTES} bytes`);
  }
  return path;
}

/** True when the env asks for unix-socket-only mode. Never throws, so a refusal path can test it before any path rule runs. */
export function unixSocketOnlyActive(env: NodeJS.ProcessEnv = process.env): boolean {
  const path = env[UNIX_SOCKET_ENV];
  return path !== undefined && path !== "";
}

/**
 * fetch for a call OCX makes to its OWN HTTP API. With the env set the call goes over the unix socket
 * (URL rewritten to http://localhost, path and query kept): a loopback TCP port is shared between
 * companies, so a credential or prompt sent there could reach another company's process. With the env
 * unset this is plain fetch with the same arguments.
 */
export const selfFetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const socket = unixSocketOnlyPath();
  if (socket === undefined) return fetch(input, init);
  const url = new URL(input instanceof Request ? input.url : String(input));
  const target = `http://localhost${url.pathname}${url.search}`;
  return fetch(input instanceof Request ? new Request(target, input) : target, { ...init, unix: socket } as RequestInit);
}) as typeof fetch;

/** `unixSocketOnlyPath` for a server start: also refuses the config that would add a TCP listener, before any bind. */
export function unixSocketOnlyPathFor(config: OcxConfig): string | undefined {
  const path = unixSocketOnlyPath();
  if (path !== undefined) assertUnixSocketOnlyCompatible(config);
  return path;
}

/** The unauthenticated loopback listener, the hub management ingress and a fixed Claude intercept port are TCP: refuse before any bind. */
export function assertUnixSocketOnlyCompatible(config: OcxConfig): void {
  // Requested port 0 keeps the intercept off only while no fixed port is configured (claude-intercept-lifecycle.ts).
  if (typeof config.claudeCode?.intercept?.port === "number") {
    throw new Error(`${UNIX_SOCKET_ENV} cannot be combined with claudeCode.intercept.port (it is a TCP listener)`);
  }
  if (config.unauthenticatedLoopbackListener?.enabled === true) {
    throw new Error(`${UNIX_SOCKET_ENV} cannot be combined with unauthenticatedLoopbackListener (it is a TCP listener)`);
  }
  if (config.runtimeRole === "hub" && config.hub?.managementIngress?.enabled) {
    throw new Error(`${UNIX_SOCKET_ENV} cannot be combined with hub.managementIngress (it is a TCP listener)`);
  }
}

/** Remove a stale socket left by a dead process. Anything that is not a socket (file, symlink, dir) is refused, never unlinked. */
export function removeStaleUnixSocket(path: string): void {
  let stat: ReturnType<typeof lstatSync>;
  try { stat = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isSocket()) throw new Error(`${UNIX_SOCKET_ENV} path exists and is not a socket: ${path}`);
  unlinkSync(path);
}

type ParentStat = { isSymbolicLink(): boolean; isDirectory(): boolean; uid: number; mode: number };

/**
 * The socket's parent must be a real directory (not a symlink), owned by this user, with no group or other
 * permission, so no other Linux user can reach the socket whatever its own mode is. Throws before any bind.
 */
export function assertPrivateSocketParent(
  path: string,
  io: { lstat?: (dir: string) => ParentStat; uid?: number | undefined } = {},
): void {
  const dir = dirname(path);
  const uid = "uid" in io ? io.uid : process.getuid?.();
  let stat: ParentStat;
  try { stat = (io.lstat ?? lstatSync)(dir); }
  catch (error) {
    throw new Error(`${UNIX_SOCKET_ENV} parent directory is not usable: ${dir} (${(error as NodeJS.ErrnoException).code ?? "error"})`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${UNIX_SOCKET_ENV} parent must be a real directory, not a symlink: ${dir}`);
  if (uid !== undefined && stat.uid !== uid) throw new Error(`${UNIX_SOCKET_ENV} parent directory is not owned by this user: ${dir}`);
  if ((stat.mode & 0o077) !== 0) throw new Error(`${UNIX_SOCKET_ENV} parent directory must allow no group or other access (mode 0700): ${dir}`);
}

/**
 * The server's options with `unix` set, typed for Bun.serve. Bun 1.4's types allow `idleTimeout` only next to hostname/port, and the
 * shared options carry idleTimeout 255; the cast is type-only, so Bun receives the same object as before (no behaviour change).
 */
export function unixServeOptions<W>(options: object, unix: string): Bun.Serve.Options<W, never> {
  return { ...options, unix } as unknown as Bun.Serve.Options<W, never>;
}

/**
 * Bind `path` as the only listener: check the parent directory, replace a stale socket, serve with `unix`
 * (no port, no hostname) under umask 0177 so the socket is created 0600, then chmod 0600 as well. A chmod
 * failure stops the server before rethrowing so nothing is left bound.
 */
export function serveOnUnixSocket<S extends { stop(closeActiveConnections?: boolean): unknown }>(
  path: string, serve: (unix: string) => S,
): S {
  assertPrivateSocketParent(path);
  removeStaleUnixSocket(path);
  const priorUmask = process.umask(0o177);
  let server: S;
  try { server = serve(path); }
  finally { process.umask(priorUmask); }
  try { chmodSync(path, 0o600); }
  catch (error) { void server.stop(true); throw error; }
  return server;
}
