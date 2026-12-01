import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";

const source = fs.readFileSync(new URL("./prompt-converter.js", import.meta.url), "utf8");
const section = (start, end) => {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing source section: ${start}`);
  return source.slice(first, last);
};
const requestSource = section("  async function apiRequest(", "  function isTrue(");
const generateSource = section("    const generate = async (", "    const renderStatus =");
const raw = "/api/generate/raw";

function mock(response, { timeout = false } = {}) {
  const calls = [];
  const receipts = [];
  const aborts = [];
  let timer;
  const state = { selectedConnectionId: "c", settings: { responseTimeoutSeconds: timeout ? 10 : 0 } };
  const context = vm.createContext({
    Headers, FormData, AbortController, state,
    core: { buildGenerationParameters: () => ({ maxTokens: 500 }) },
    requestRetryCore: { parseRetryAfter: (v) => v === null ? null : Number(v) * 1000 },
    hostMarinara: {
      fetch: async (path, options) => {
        calls.push({ path, options });
        if (timeout) { timer(); throw new DOMException("Aborted", "AbortError"); }
        return response();
      },
      setTimeout: (fn) => { timer = fn; return 1; }, clearTimeout: () => {},
    },
    connectionById: (id) => ({ id }), flushSessionSave: async () => {},
    abortRun: async (...args) => { aborts.push(args); },
    recordGenerationReceipt: (...args) => receipts.push(args),
    DOMException,
  });
  vm.runInContext(requestSource + "\n" + generateSource + "\n globalThis.request = apiRequest; globalThis.generate = generate;", context);
  return { calls, receipts, aborts, generate: () => context.generate([{ role: "user", content: "test" }], "run"), request: context.request };
}

test("old and new Engine success and abort envelopes retain their shape", async () => {
  for (const body of [{ content: "{}", runId: "run" }, { aborted: true, runId: "run" }]) {
    const m = mock(() => Response.json(body));
    assert.deepEqual(JSON.parse(JSON.stringify(await m.generate())), body);
    assert.equal(m.calls.length, 1);
    assert.equal(m.calls[0].path, raw);
    assert.deepEqual(JSON.parse(m.calls[0].options.body), {
      connectionId: "c", messages: [{ role: "user", content: "test" }],
      parameters: { maxTokens: 500 }, streaming: false, runId: "run",
    });
  }
});

test("raw failures never replay a model request, and legacy HTTP status is not upstream status", async () => {
  for (const status of [429, 500, 503]) {
    const m = mock(() => Response.json({ error: "legacy" }, { status, headers: { "Retry-After": "2" } }));
    await assert.rejects(m.generate(), e => e.message === "legacy" && e.httpStatus === status && e.status === undefined && e.retryAfterMs === 2000 && e.retryable === undefined);
    assert.equal(m.calls.length, 1);
    assert.equal(m.receipts.length, 0);
  }
});

test("new error contract preserves only typed fields, including false and zero", async () => {
  const fields = { status: 429, requestOutcomeUnknown: false, permanentRejection: false, retryable: false,
    retryAfterMs: 0, retryBudgetExhausted: true, compatibilityCorrectionAttempted: false, fallbackAttempted: true };
  const m = mock(() => Response.json({ error: "model failure", ...fields, secret: "not copied" }, { status: 500, headers: { "Retry-After": "2" } }));
  await assert.rejects(m.generate(), e => {
    assert.equal(e.httpStatus, 500);
    for (const [key, value] of Object.entries(fields)) assert.equal(e[key], value, key);
    assert.equal(e.secret, undefined);
    return true;
  });
  assert.equal(m.calls.length, 1);
  const malformed = mock(() => Response.json({ error: "bad fields", status: "429", retryable: "false", retryAfterMs: -1 }, { status: 500 }));
  await assert.rejects(malformed.generate(), e => e.status === undefined && e.retryable === undefined && e.retryAfterMs === null);
});

test("non-model API status and Retry-After retain their existing semantics", async () => {
  const m = mock(() => Response.json({ error: "limit" }, { status: 429, headers: { "Retry-After": "3" } }));
  await assert.rejects(m.request("/api/chats"), e => e.status === 429 && e.retryAfterMs === 3000);
});

test("local timeout sends one abort and never replays the generation", async () => {
  const m = mock(() => { throw new Error("not reached"); }, { timeout: true });
  await assert.rejects(m.generate(), e => e.name === "TimeoutError" && e.requestOutcomeUnknown === true && e.retryable === false);
  assert.equal(m.calls.length, 1);
  assert.deepEqual(m.aborts, [["run", "c"]]);
});
