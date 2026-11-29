import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const filename = new URL("./chat-transcript-importer.js", import.meta.url);
const source = fs.readFileSync(filename, "utf8").replace(
  "  mountLauncher();",
  "  globalThis.loadChoices = loadChoices;\n  mountLauncher();",
);

function mockImporter(responses) {
  const requests = [];
  const context = vm.createContext({
    Headers,
    document: { querySelector: () => null, body: {} },
    MutationObserver: class {
      observe() {}
    },
    marinara: {
      fetch: async (path, { method }) => {
        assert.equal(method, "GET");
        requests.push(path);
        assert.ok(Object.hasOwn(responses, path), `Unexpected request: ${path}`);
        const { body, status = 200 } = responses[path];
        return Response.json(body, { status });
      },
      onCleanup() {},
      log: { info() {} },
    },
  });
  vm.runInContext(source, context, { filename: filename.pathname });
  return { requests, loadChoices: context.loadChoices };
}

test("legacy character and persona arrays retain filtering, name fallbacks and sorting", async () => {
  const { requests, loadChoices } = mockImporter({
    "/api/characters": { body: [
      { id: "z", data: '{"name":"Zulu"}' },
      { id: "a", data: "{", comment: "Alpha" },
      { id: 1, name: "Ignored" },
    ] },
    "/api/characters/personas/list": { body: [
      { id: "z", isActive: "true" },
      { id: "a", name: "Alpha", isActive: false },
    ] },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await loadChoices())), {
    characters: [{ id: "a", name: "Alpha" }, { id: "z", name: "Zulu" }],
    personas: [{ id: "a", name: "Alpha", active: false }, { id: "z", name: "z", active: true }],
  });
  assert.deepEqual(requests, ["/api/characters", "/api/characters/personas/list"]);
});

test("all Engine 2.5.3 pages are collected before sorting and offsets count raw rows", async () => {
  const makeRows = (offset, count) => Array.from({ length: count }, (_, index) => ({
    id: String(offset + index),
    name: "Middle",
  }));
  const firstPage = makeRows(0, 100);
  const secondPage = [null, ...makeRows(101, 98), { id: "199", name: "Zulu" }];
  const thirdPage = [{ id: "200", data: { name: "Alpha" } }];
  const { requests, loadChoices } = mockImporter({
    "/api/characters": { body: { items: firstPage, offset: 0, limit: 100, hasMore: true } },
    "/api/characters?offset=100": { body: { items: secondPage, offset: 100, limit: 100, hasMore: true } },
    "/api/characters?offset=200": { body: { items: thirdPage, offset: 200, limit: 100, hasMore: false } },
    "/api/characters/personas/list": { body: { items: [{ id: "p", isActive: true }] } },
  });

  const { characters, personas } = await loadChoices();
  assert.equal(characters.length, 200);
  assert.equal(characters[0].id, "200");
  assert.equal(characters.at(-1).id, "199");
  assert.equal(personas[0].active, true);
  assert.deepEqual(requests, [
    "/api/characters",
    "/api/characters/personas/list",
    "/api/characters?offset=100",
    "/api/characters?offset=200",
  ]);
});

test("an empty page stops pagination even when the response advertises another page", async () => {
  const { requests, loadChoices } = mockImporter({
    "/api/characters": { body: { items: [], offset: 0, limit: 100, hasMore: true } },
    "/api/characters/personas/list": { body: [] },
  });

  assert.equal((await loadChoices()).characters.length, 0);
  assert.deepEqual(requests, ["/api/characters", "/api/characters/personas/list"]);
});

test("a failed later page rejects the load instead of showing partial character choices", async () => {
  const { loadChoices } = mockImporter({
    "/api/characters": { body: { items: [{ id: "1" }], hasMore: true } },
    "/api/characters?offset=1": { body: { error: "Page unavailable" }, status: 503 },
    "/api/characters/personas/list": { body: [] },
  });

  await assert.rejects(loadChoices(), { name: "MarinaraApiError", message: "Page unavailable", status: 503 });
});
