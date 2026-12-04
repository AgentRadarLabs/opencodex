/**
 * Protobuf-free bridge between always-loaded server code (shutdown, memory budget) and the Cursor
 * native-exec modules, which pull @bufbuild/protobuf and are only loaded once a cursor turn runs.
 *
 * native-exec.ts and native-exec-shell.ts call the register functions when they load. Until then the
 * defaults below describe an empty store, which is exactly what a never-loaded module would report.
 * This file must not import anything from ./gen or @bufbuild/protobuf.
 */
import type { AdmissionMetrics } from "../../lib/admission";

export interface CursorShellTerminationReport {
  attempted: number;
  closed: number;
  unresolved: number;
  killFailures: number;
}

export interface CursorShellHooks {
  admissionMetrics(): Readonly<AdmissionMetrics>;
  beginShutdown(): void;
  terminateAll(): Promise<CursorShellTerminationReport>;
}

export interface CursorBlobHooks {
  snapshot(): { count: number; bytes: number; evictableBytes: number; pinnedBytes: number; oldestAt: number | null };
  evictOldest(): number;
}

let shellHooks: CursorShellHooks | null = null;
let shellShutdownStarted = false;
let blobHooks: CursorBlobHooks | null = null;

export function registerCursorShellHooks(next: CursorShellHooks): void {
  shellHooks = next;
  // A shutdown that began before this module loaded must still stop new background shells.
  if (shellShutdownStarted) next.beginShutdown();
}

/** Test-only: forget a recorded shutdown, as the shell module's own reset does. */
export function resetCursorShellHooksShutdownForTests(): void {
  shellShutdownStarted = false;
}

export function registerCursorBlobHooks(next: CursorBlobHooks): void {
  blobHooks = next;
}

export function backgroundShellAdmissionMetrics(): Readonly<AdmissionMetrics> {
  return shellHooks?.admissionMetrics() ?? { active: 0, peak: 0, admitted: 0, rejected: 0, releaseMisses: 0 };
}

export function beginBackgroundShellShutdown(): void {
  shellShutdownStarted = true;
  shellHooks?.beginShutdown();
}

export async function terminateAllBackgroundShells(): Promise<CursorShellTerminationReport> {
  return shellHooks ? shellHooks.terminateAll() : { attempted: 0, closed: 0, unresolved: 0, killFailures: 0 };
}

export function cursorBlobRetainedStoreSnapshot(): ReturnType<CursorBlobHooks["snapshot"]> {
  return blobHooks?.snapshot() ?? { count: 0, bytes: 0, evictableBytes: 0, pinnedBytes: 0, oldestAt: null };
}

export function evictOldestCursorBlobForBudget(): number {
  return blobHooks?.evictOldest() ?? 0;
}
