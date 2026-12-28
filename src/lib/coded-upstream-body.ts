/**
 * Coded request bytes -> the string they encode (AgentRadar fork, anthropicRequestCompression).
 *
 * The final send (`src/server/responses/request-compression.ts`) records each body it compresses, so a wrapper
 * below it that reads the wire body (the passive key observation reads its model) still sees the JSON it
 * would have seen uncompressed, whichever codec (gzip or zstd) coded them: the map holds the source string, so no
 * decoding happens. Weak: an entry goes with its bytes. Kept in lib so a reader needs no
 * import of the server send path.
 */
const originals = new WeakMap<object, string>();

export function rememberCodedUpstreamBody(coded: object, source: string): void {
  originals.set(coded, source);
}

/** The uncompressed string for bytes the final send coded; any other body is returned unchanged. */
export function originalUpstreamBody<T>(body: T): T | string {
  return body !== null && typeof body === "object" ? originals.get(body) ?? body : body;
}
