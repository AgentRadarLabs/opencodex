// AgentRadar (AGE-10110): a Claude 429 that is only a short pause waits, then tries ONCE more on the same account and model.
// Every case asserts the exact upstream calls per account on the native Messages route. Sleeping is faked: only the
// timers `sleepWithAbort` sets are fired at once and their delay recorded. Responses carry headers only.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createAnthropicInstanceFixture, instanceFixtureCredential, type AnthropicInstanceFixture,
} from "../helpers/anthropic-instance-fixture";

const MORE = [
  { id: "shared-slot-3", access: "synthetic-anthropic-3-access", uuid: "55555555-5555-4555-8555-555555555555" },
  { id: "shared-slot-4", access: "synthetic-anthropic-4-access", uuid: "66666666-6666-4666-8666-666666666666" },
];
const ENV = ["OPENCODEX_AGENTRADAR", "OPENCODEX_AGENTRADAR_SHORT_PAUSE"] as const;
const originalEnv = ENV.map(key => process.env[key]);
let f: AnthropicInstanceFixture;
let ingress: typeof import("../../src/server/claude-messages");
let identity: typeof import("../../src/oauth/anthropic-identity");
let pacing: typeof import("../../src/providers/request-pacing");
let releaseSpend: (() => void) | undefined;
let calls: string[];
let bodies: string[];
let warnings: string[];
/** Delays asked of `sleepWithAbort`, in ms. */
let waits: number[];
/** When set, the wait never ends by itself and this runs instead (the caller hangs up). */
let onWait: (() => void) | undefined;
/** Runs once while the first wait is pending; the wait ends after it. */
let duringWait: (() => Promise<void>) | undefined;
/** Tokens given to a slot during a case, by account label. */
const renewed = new Map<string, string>();
/** Frozen clock; every case starts an hour after the last, so no turn taken by an earlier case is still ahead. */
let now = Date.now();
const restorations: Array<() => void> = [];

const score = (key: string, id: string) => createHash("sha256").update(`${key}\0${id}`).digest("hex");
const rank = (key: string, ids: readonly string[]) => [...ids].sort((a, b) => (score(key, b) > score(key, a) ? 1 : -1));
/** A session key whose hash order over `ids` starts with `order`. */
function sessionWithOrder(prefix: string, ids: readonly string[], order: readonly string[]): string {
  for (let i = 0; i < 20_000; i++) {
    const key = `${prefix}-${i}`;
    const ranked = rank(key, ids);
    if (order.every((id, index) => ranked[index] === id)) return key;
  }
  throw new Error("no session key found for the wanted hash order");
}
const anthropicLines = () => warnings.filter(line => line.startsWith("[anthropic-429]"));

function setSwitches(agentRadar: boolean, shortPause: boolean): void {
  if (agentRadar) process.env.OPENCODEX_AGENTRADAR = "1"; else delete process.env.OPENCODEX_AGENTRADAR;
  if (shortPause) process.env.OPENCODEX_AGENTRADAR_SHORT_PAUSE = "1"; else delete process.env.OPENCODEX_AGENTRADAR_SHORT_PAUSE;
}

beforeEach(async () => {
  setSwitches(true, true);
  f = await createAnthropicInstanceFixture({ anthropic: { enabled: true, strategy: "round-robin" } });
  [ingress, identity, pacing] = await Promise.all([
    import("../../src/server/claude-messages"), import("../../src/oauth/anthropic-identity"), import("../../src/providers/request-pacing"),
  ]);
  releaseSpend = (await import("../helpers/owned-spend-home")).acquireOwnedSpendHome();
  (await import("../../src/responses/reasoning-replay-cache")).clearReasoningReplayCacheForTests();
  calls = [];
  bodies = [];
  warnings = [];
  waits = [];
  onWait = undefined;
  duringWait = undefined;
  renewed.clear();
  now += 3_600_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  const realSetTimeout = globalThis.setTimeout;
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((handler: () => void, ms?: number, ...rest: unknown[]) => {
    if (!new Error().stack?.includes("sleepWithAbort")) return realSetTimeout(handler, ms, ...rest as []);
    waits.push(ms ?? 0);
    const meanwhile = duringWait;
    if (meanwhile) {
      duringWait = undefined;
      void meanwhile().finally(() => handler());
      return realSetTimeout(() => {}, 0);
    }
    if (!onWait) return realSetTimeout(handler, 0);
    queueMicrotask(onWait);
    return realSetTimeout(handler, 600_000);
  }) as unknown as typeof setTimeout);
  restorations.push(() => clock.mockRestore(), () => warn.mockRestore(), () => timers.mockRestore());
  f.config.protocols = { rollout: { managedMessagesNative: true, managedMessagesNativeOAuth: true } };
  f.config.providers.anthropic!.models = [f.model];
  f.publishConfig();
});

afterEach(async () => {
  for (const restore of restorations.splice(0).reverse()) restore();
  pacing?.resetProviderRequestPacingForTest();
  releaseSpend?.();
  releaseSpend = undefined;
  await f?.dispose();
  ENV.forEach((key, i) => { if (originalEnv[i] === undefined) delete process.env[key]; else process.env[key] = originalEnv[i]; });
});

type Reply = (accountId: string, callIndex: number) => Response | Promise<Response>;
let reply: Reply = () => { throw new Error("no reply set"); };
const accountIdForToken = (token: string): string => {
  const fresh = renewed.get(token);
  if (fresh) return fresh;
  const extra = MORE.find(account => account.access === token);
  if (extra) return extra.id;
  const slot = [1, 2].find(candidate => token === instanceFixtureCredential("anthropic", candidate).access);
  return slot ? f.ids[slot - 1]! : `unknown:${token}`;
};
const ok = () => Response.json({ id: "msg_fixture", type: "message", role: "assistant", model: f.model,
  content: [{ type: "text", text: "fixture reply" }], stop_reason: "end_turn", stop_sequence: null,
  usage: { input_tokens: 9, output_tokens: 3 } });
const limited = (headers: Record<string, string> = {}) => new Response(null, { status: 429, headers });

/** Seeds `accounts` Claude sign-ins (1, 2 or 4) and answers every upstream send from `reply`. */
async function seed(accounts = 2): Promise<string[]> {
  await f.seed(["anthropic"]);
  for (const extra of MORE.slice(0, Math.max(0, accounts - 2))) {
    await f.store.saveCredential("anthropic", { access: extra.access, refresh: `${extra.id}-refresh`, expires: Date.now() + 3_600_000,
      source: "oauth", accountId: extra.uuid, anthropicIdentity: identity.bindAnthropicIdentity(extra.access, extra.uuid) });
  }
  await f.store.mutateStore(auth => {
    const set = auth.anthropic!;
    MORE.forEach((extra, i) => { if (set.accounts[i + 2]) set.accounts[i + 2]!.id = extra.id; });
    if (accounts === 1) set.accounts = set.accounts.slice(0, 1);
    set.activeAccountId = f.ids[0];
  });
  f.config.providers.anthropic!.fetch = (async (_input, init) => {
    const account = accountIdForToken(new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "") ?? "");
    const index = calls.length;
    calls.push(account);
    bodies.push(Buffer.from(await new Response(init?.body).arrayBuffer()).toString("base64"));
    return reply(account, index);
  }) as typeof fetch;
  return [f.ids[0], f.ids[1], ...MORE.map(extra => extra.id)].slice(0, accounts);
}

async function send(sessionKey: string | null, extraHeaders: Record<string, string> = {}, signal?: AbortSignal) {
  const response = await ingress.handleClaudeMessages(new Request("http://localhost/v1/messages", {
    method: "POST", signal, headers: { "content-type": "application/json", authorization: "Bearer fixture-admission-token",
      "x-api-key": "fixture-caller-key", ...(sessionKey ? { "x-claude-code-session-id": sessionKey } : {}), ...extraHeaders },
    body: JSON.stringify({ model: `anthropic/${f.model}`, max_tokens: 64, stream: false,
      messages: [{ role: "user", content: "fixture question" }] }),
  }), f.config, { model: "", provider: "" }, { requestId: crypto.randomUUID(), start: Date.now() });
  const text = await response.text();
  return { response, text };
}
const eligible = () => f.routing.anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(Date.now());
const pin = (accountId: string) => ({ "x-agentradar-account-provider": "claude", "x-agentradar-account-id": accountId });
const line = (rest: string) => `[anthropic-429] kind="shared-quota" model="${f.model}" ${rest}`;
const HEADERLESS = "unified=- w5h=- w7d=- w7d_oi=-";

describe("short pause: wait, then one more try on the same account", () => {
  test("a: Retry-After 12 then 200: A, A with the same bytes; 12 s wait; A not held; one line with waitS=12", async () => {
    const [A, B] = await seed() as [string, string];
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "12" }) : ok();
    const { response, text } = await send(sessionWithOrder("a", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A]);
    expect(waits).toEqual([12_000]);
    expect(bodies[0]!.length).toBeGreaterThan(0);
    expect(bodies[1]).toBe(bodies[0]!);
    expect(eligible()).toContain(A);
    expect(anthropicLines()).toEqual([line(`${HEADERLESS} retryAfterS=12 resetInS=- waitS=12`)]);
  });

  test.each([false, true])("b: Retry-After 12 twice (switch %p): one extra A first, then the same move to B", async on => {
    setSwitches(true, on);
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited({ "retry-after": "12" }) : ok();
    const { response, text } = await send(sessionWithOrder("b", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual(on ? [A, A, B] : [A, B]);
    expect(waits).toEqual(on ? [12_000] : []);
    expect(eligible()).not.toContain(A);
    expect(anthropicLines()).toEqual([
      ...(on ? [line(`${HEADERLESS} retryAfterS=12 resetInS=- waitS=12`)] : []),
      line(`${HEADERLESS} retryAfterS=12 resetInS=-${on ? " again=1" : ""}`),
    ]);
  });

  test.each([false, true])("b: four accounts, all refused with Retry-After 12 (switch %p): the extra A costs no move", async on => {
    setSwitches(true, on);
    const ids = await seed(4);
    const [A, B, C, D] = ids as [string, string, string, string];
    reply = () => limited({ "retry-after": "12" });
    const { response } = await send(sessionWithOrder("b4", ids, [A, B, C, D]));
    expect(response.status).toBe(429);
    expect(calls).toEqual(on ? [A, A, B, C, D] : [A, B, C, D]);
    // `again=1` is only the second refusal of one account; the next account's first refusal does not carry it.
    expect(anthropicLines().map(text => text.includes("again=1"))).toEqual(on ? [false, true, false, false, false] : [false, false, false, false]);
  });

  test.each([false, true])("c: Retry-After 32 (switch %p): no wait, A then B", async on => {
    setSwitches(true, on);
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited({ "retry-after": "32" }) : ok();
    const { response, text } = await send(sessionWithOrder("c", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(waits).toEqual([]);
    expect(anthropicLines()).toEqual([line(`${HEADERLESS} retryAfterS=32 resetInS=-`)]);
  });

  test("d: no Retry-After: wait 10 s, then A again", async () => {
    const [A, B] = await seed() as [string, string];
    reply = (_account, index) => index === 0 ? limited() : ok();
    const { response, text } = await send(sessionWithOrder("d", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A]);
    expect(waits).toEqual([10_000]);
    expect(anthropicLines()).toEqual([line(`${HEADERLESS} retryAfterS=- resetInS=- waitS=10`)]);
  });

  test.each(["5h", "7d"])("e: %s window rejected, even with Retry-After 2: no wait, A then B", async window => {
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited({ "retry-after": "2", "anthropic-ratelimit-unified-status": "rejected",
      [`anthropic-ratelimit-unified-${window}-status`]: "rejected" }) : ok();
    const { response, text } = await send(sessionWithOrder("e", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(waits).toEqual([]);
    expect(anthropicLines()[0]).not.toContain("waitS=");
  });

  test("f: no Retry-After but the unified reset is days away: no wait, A then B", async () => {
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited({ "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3 * 86_400) }) : ok();
    const { response, text } = await send(sessionWithOrder("f", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(waits).toEqual([]);
  });

  test("g: pinned account always refused: A, A, then the 429, never B", async () => {
    const [A, B] = await seed() as [string, string];
    reply = () => limited({ "retry-after": "2" });
    const { response } = await send("pinned-session", pin(A));
    expect(response.status).toBe(429);
    expect(calls).toEqual([A, A]);
    expect(waits).toEqual([2_000]);
    expect(anthropicLines()).toEqual([
      line(`${HEADERLESS} retryAfterS=2 resetInS=- waitS=2`),
      line(`${HEADERLESS} retryAfterS=2 resetInS=- again=1`),
    ]);
    expect(eligible()).toContain(B);
  });

  /** The first `count` sends answer together, each with Retry-After 2; every later send succeeds. */
  function refuseTogether(count: number): void {
    let release!: () => void;
    const all = new Promise<void>(resolve => { release = resolve; });
    reply = async (_account, index) => {
      if (index >= count) return ok();
      if (index === count - 1) release();
      await all;
      return limited({ "retry-after": "2" });
    };
  }

  test("h: three calls at once on A: their second tries are one second apart; every line says waitS=2", async () => {
    const [A] = await seed() as [string];
    refuseTogether(3);
    const results = await Promise.all([1, 2, 3].map(() => send("pinned-session", pin(A))));
    expect(results.map(result => result.response.status)).toEqual([200, 200, 200]);
    expect(calls).toEqual([A, A, A, A, A, A]);
    expect([...waits].sort((a, b) => a - b)).toEqual([2_000, 3_000, 4_000]);
    // The log names the pause, not the extra seconds in line.
    expect(anthropicLines()).toEqual(Array(3).fill(line(`${HEADERLESS} retryAfterS=2 resetInS=- waitS=2`)));
  });

  test.each([0, 0.5, 0.999])("i: fourteen calls at once: none is turned into a limit; the surplus lands inside its 10 s (random %p)", async random => {
    const [A] = await seed() as [string];
    const dice = spyOn(Math, "random").mockReturnValue(random);
    restorations.push(() => dice.mockRestore());
    refuseTogether(14);
    const results = await Promise.all(Array.from({ length: 14 }, () => send("pinned-session", pin(A))));
    expect(results.map(result => result.response.status)).toEqual(Array(14).fill(200));
    expect(calls).toEqual(Array(28).fill(A));
    // Eleven own seconds from the pause to 10 s after it, then three that share.
    const own = Array.from({ length: 11 }, (_, i) => 2_000 + i * 1_000);
    const shared = 2_000 + Math.floor(random * 10_000);
    expect([...waits].sort((a, b) => a - b)).toEqual([...own, shared, shared, shared].sort((a, b) => a - b));
    expect(anthropicLines()).toEqual(Array(14).fill(line(`${HEADERLESS} retryAfterS=2 resetInS=- waitS=2`)));
    expect(eligible()).toContain(A);
  });

  /** Each send in turn is refused once with its own Retry-After, then succeeds; the clock stands still. */
  async function pausesInTurn(account: string, seconds: number[]): Promise<void> {
    for (const pause of seconds) {
      const first = calls.length;
      reply = (_account, index) => index === first ? limited({ "retry-after": String(pause) }) : ok();
      const { response, text } = await send("pinned-session", pin(account));
      expect(response.status, text).toBe(200);
    }
  }

  test("p: behind a booked 30 s pause, calls with Retry-After 2 wait about 2 s", async () => {
    const [A] = await seed() as [string];
    await pausesInTurn(A, [30, 2, 2]);
    expect(waits).toEqual([30_000, 2_000, 3_000]);
    expect(anthropicLines().map(text => text.split(" ").at(-1))).toEqual(["waitS=30", "waitS=2", "waitS=2"]);
  });

  test("p: a booked second is skipped while another is free", async () => {
    const [A] = await seed() as [string];
    await pausesInTurn(A, [5, 2, 2, 2, 2]);
    expect(waits).toEqual([5_000, 2_000, 3_000, 4_000, 6_000]);
  });

  test("q: a caller that hangs up frees its second", async () => {
    const [A] = await seed() as [string];
    const controller = new AbortController();
    onWait = () => controller.abort();
    reply = () => limited({ "retry-after": "2" });
    expect((await send("pinned-session", pin(A), controller.signal)).response.status).toBe(499);
    onWait = undefined;
    await pausesInTurn(A, [2, 2]);
    expect(waits).toEqual([2_000, 2_000, 3_000]);
  });

  const RENEWED = "synthetic-renewed-access";
  /** Puts a new access token in A's slot, for the same provider account or (`uuid`) for another one. */
  const replaceToken = (accountId: string, uuid?: string) => () => f.store.mutateStore(auth => {
    const row = auth.anthropic!.accounts.find(account => account.id === accountId)!;
    const owner = uuid ?? row.credential.accountId!;
    row.credential = { ...row.credential, access: RENEWED, refresh: "synthetic-renewed-refresh", accountId: owner,
      anthropicIdentity: identity.bindAnthropicIdentity(RENEWED, owner) };
  }).then(() => {});

  test.each([true, false])("r: token renewed during the wait (pinned %p): the second try is on the same account with the new token", async pinned => {
    const [A, B] = await seed() as [string, string];
    renewed.set(RENEWED, `${A}:renewed`);
    duringWait = replaceToken(A);
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    const { response, text } = await send(sessionWithOrder("r", [A, B], [A]), pinned ? pin(A) : {});
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, `${A}:renewed`]);
  });

  test.each([true, false])("r: another provider account in the slot after the wait (pinned %p): no second try", async pinned => {
    const [A, B] = await seed() as [string, string];
    renewed.set(RENEWED, `${A}:other`);
    duringWait = replaceToken(A, "77777777-7777-4777-8777-777777777777");
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    const { response } = await send(sessionWithOrder("r2", [A, B], [A]), pinned ? pin(A) : {});
    expect(response.status).toBe(429);
    expect(calls).toEqual([A]);
  });

  test.each([true, false])("s: another call holds A during the wait (pinned %p): the hold is neither replaced nor shortened", async pinned => {
    const [A, B] = await seed() as [string, string];
    const health = () => f.routing.anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(A);
    let held: ReturnType<typeof health> = null;
    duringWait = async () => {
      expect((await send("other-chat", pin(A))).response.status).toBe(429);
      held = health();
    };
    reply = (account, index) => account !== A ? ok() : limited({ "retry-after": index === 0 ? "2" : "3600" });
    const { response, text } = await send(sessionWithOrder("s", [A, B], [A]), pinned ? pin(A) : {});
    expect(held).not.toBeNull();
    expect(held!.cooldownUntil! - Date.now()).toBe(3_600_000);
    expect(health()).toEqual(held);
    expect(response.status, text).toBe(pinned ? 429 : 200);
    expect(calls).toEqual(pinned ? [A, A] : [A, A, B]);
  });

  const activeAccount = () => f.store.captureOAuthAccountSelection("anthropic")!.accountId;

  test("t: no session key, another chat moves the active account during the wait: the second try is still on A", async () => {
    const ids = await seed() as [string, string];
    const other = () => ids.find(id => id !== calls[0])!;
    duringWait = async () => {
      expect(await f.store.setActiveAccount("anthropic", other())).toBe(true);
    };
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    const { response, text } = await send(null);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([calls[0]!, calls[0]!]);
  });

  test("t: no session key, an account chosen by hand during the wait wins", async () => {
    const ids = await seed() as [string, string];
    const other = () => ids.find(id => id !== calls[0])!;
    duringWait = async () => {
      // The same three steps as the management route's manual switch.
      expect(await f.store.setActiveAccount("anthropic", other())).toBe(true);
      const routing = f.routing.anthropicRoutingFor("anthropic");
      routing.resetAnthropicRoutingForManualSelection(other());
      await routing.flushAnthropicManualSelectionReset();
    };
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    const { response, text } = await send(null);
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([calls[0]!, other()]);
    expect(activeAccount()).toBe(other());
  });

  /** Three refusals together, then the first second try is refused too; anything on A after that would succeed. */
  function refuseThenOneSecondTry(accountId: string): void {
    let release!: () => void;
    const all = new Promise<void>(resolve => { release = resolve; });
    reply = async (account, index) => {
      if (index === 2) release();
      if (index < 3) await all;
      return account === accountId && index < 4 ? limited({ "retry-after": "2" }) : ok();
    };
  }

  test("n: pinned calls still waiting when a second try is refused end as 429 without another send", async () => {
    const [A] = await seed() as [string];
    refuseThenOneSecondTry(A);
    const results = await Promise.all([1, 2, 3].map(() => send("pinned-session", pin(A))));
    expect(results.map(result => result.response.status)).toEqual([429, 429, 429]);
    expect(calls).toEqual([A, A, A, A]);
  });

  test("n: pool calls still waiting when a second try is refused move to B", async () => {
    const [A, B] = await seed() as [string, string];
    refuseThenOneSecondTry(A);
    const results = await Promise.all([0, 1, 2].map(i => send(sessionWithOrder(`n${i}`, [A, B], [A]))));
    expect(results.map(result => result.response.status)).toEqual([200, 200, 200]);
    expect(calls).toEqual([A, A, A, A, B, B, B]);
  });

  test.each([false, true])("o: Responses bridge lane, four accounts all refused (switch %p): the extra A costs no move", async on => {
    setSwitches(true, on);
    const ids = await seed(4);
    const [A, B, C, D] = ids as [string, string, string, string];
    reply = () => limited({ "retry-after": "12" });
    const { handleResponses } = await import("../../src/server/responses");
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json", "x-claude-code-session-id": sessionWithOrder("o", ids, [A, B, C, D]) },
      body: JSON.stringify({ model: `anthropic/${f.model}`, input: "fixture question", stream: false }),
    }), f.config, { model: "", provider: "" });
    await response.text();
    expect(response.status).toBe(429);
    expect(calls.slice(0, on ? 2 : 1)).toEqual(on ? [A, A] : [A]);
    // Which accounts the moves reach is the pool's order; every one of the four is tried, the refused one once more.
    expect(calls).toHaveLength(on ? 5 : 4);
    expect([...new Set(calls)].sort()).toEqual([...ids].sort());
    expect(waits).toEqual(on ? [12_000] : []);
  });

  async function bridge(): Promise<number> {
    const { handleResponses } = await import("../../src/server/responses");
    const response = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: `anthropic/${f.model}`, input: "fixture question", stream: false }),
    }), f.config, { model: "", provider: "" });
    await response.text();
    return response.status;
  }

  test("t: bridge lane, no session key, another chat moves the active account: the second try is still on A", async () => {
    const ids = await seed() as [string, string];
    duringWait = async () => {
      expect(await f.store.setActiveAccount("anthropic", ids.find(id => id !== calls[0])!)).toBe(true);
    };
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    expect(await bridge()).toBe(200);
    expect(calls).toEqual([calls[0]!, calls[0]!]);
  });

  test("r: bridge lane, token renewed during the wait: same account, new token", async () => {
    const [A] = await seed(1) as [string];
    renewed.set(RENEWED, `${A}:renewed`);
    duringWait = replaceToken(A);
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "2" }) : ok();
    expect(await bridge()).toBe(200);
    expect(calls).toEqual([A, `${A}:renewed`]);
  });

  test("j: the caller hangs up during the wait: no second send", async () => {
    const [A, B] = await seed() as [string, string];
    const controller = new AbortController();
    onWait = () => controller.abort();
    reply = () => limited({ "retry-after": "12" });
    const { response } = await send(sessionWithOrder("j", [A, B], [A]), {}, controller.signal);
    expect(response.status).toBe(499);
    expect(waits).toEqual([12_000]);
    expect(calls).toEqual([A]);
  });

  test("k: switch unset: A then B at once, no waitS", async () => {
    setSwitches(true, false);
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited() : ok();
    const { response, text } = await send(sessionWithOrder("k", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(waits).toEqual([]);
    expect(anthropicLines()).toEqual([line(`${HEADERLESS} retryAfterS=- resetInS=-`)]);
  });

  test.each([false, true])("l: OPENCODEX_AGENTRADAR unset (switch %p): stock A then B, no wait, no line", async on => {
    setSwitches(false, on);
    const [A, B] = await seed() as [string, string];
    reply = account => account === A ? limited({ "retry-after": "12" }) : ok();
    const { response, text } = await send(sessionWithOrder("l", [A, B], [A]));
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, B]);
    expect(waits).toEqual([]);
    expect(anthropicLines()).toEqual([]);
  });

  test("m: a company with one Claude account also waits and tries again", async () => {
    const [A] = await seed(1) as [string];
    reply = (_account, index) => index === 0 ? limited({ "retry-after": "12" }) : ok();
    const { response, text } = await send("one-account-session");
    expect(response.status, text).toBe(200);
    expect(calls).toEqual([A, A]);
    expect(waits).toEqual([12_000]);
  });
});
