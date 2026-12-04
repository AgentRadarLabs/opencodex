import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { isAbsolute } from "node:path";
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

/**
 * Bind `path` as the only listener: replace a stale socket, serve with `unix` (no port, no hostname),
 * then chmod 0600. A chmod failure stops the server before rethrowing so nothing is left bound.
 * The private parent directory closes the bind-to-chmod window.
 */
export function serveOnUnixSocket<S extends { stop(closeActiveConnections?: boolean): unknown }>(
  path: string, serve: (unix: string) => S,
): S {
  removeStaleUnixSocket(path);
  const server = serve(path);
  try { chmodSync(path, 0o600); }
  catch (error) { void server.stop(true); throw error; }
  return server;
}
