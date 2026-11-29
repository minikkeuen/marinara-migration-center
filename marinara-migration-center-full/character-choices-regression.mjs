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
      { id: "", name: "Blank ID" },
      { id: "a", name: "Duplicate ID" },
    ] },
    "/api/characters/personas/list": { body: [
      { id: "z", isActive: "true" },
      { id: "a", name: "Alpha", isActive: false },
    ] },
  });

  assert.deepEqual(JSON.parse(JSON.stringify(await loadChoices())), {
    characters: [
      { id: "a", name: "Alpha" },
      { id: "", name: "Blank ID" },
      { id: "a", name: "Duplicate ID" },
      { id: "z", name: "Zulu" },
    ],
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
  const secondPage = [...makeRows(100, 2), { id: "102", name: "Zulu" }];
  const thirdPage = [{ id: "103", data: { name: "Alpha" } }];
  const { requests, loadChoices } = mockImporter({
    "/api/characters": { body: { items: firstPage, offset: 0, limit: 100, hasMore: true } },
    "/api/characters?offset=100": { body: { items: secondPage, offset: 100, limit: 100, hasMore: true } },
    "/api/characters?offset=103": { body: { items: thirdPage, offset: 103, limit: 100, hasMore: false } },
    "/api/characters/personas/list": { body: { items: [{ id: "p", isActive: true }] } },
  });

  const { characters, personas } = await loadChoices();
  assert.equal(characters.length, 104);
  assert.equal(characters[0].id, "103");
  assert.equal(characters.at(-1).id, "102");
  assert.equal(personas[0].active, true);
  assert.deepEqual(requests, [
    "/api/characters",
    "/api/characters/personas/list",
    "/api/characters?offset=100",
    "/api/characters?offset=103",
  ]);
});

test("an empty first page must also be the final page", async () => {
  const page = { items: [], offset: 0, limit: 100, hasMore: false };
  const { requests, loadChoices } = mockImporter({
    "/api/characters": { body: page },
    "/api/characters/personas/list": { body: [] },
  });

  assert.equal((await loadChoices()).characters.length, 0);
  assert.deepEqual(requests, ["/api/characters", "/api/characters/personas/list"]);

  page.hasMore = true;
  await assert.rejects(loadChoices(), /페이지 응답이 올바르지 않습니다/);
});

test("invalid continuation metadata rejects the entire list", async () => {
  const lastPage = { items: [{ id: "second" }], offset: 1, limit: 100, hasMore: false };
  const invalidPages = [
    ["array response", lastPage.items],
    ["null response", null],
    ["missing offset", { ...lastPage, offset: undefined }],
    ["repeated offset", { ...lastPage, offset: 0 }],
    ["skipped offset", { ...lastPage, offset: 2 }],
    ["string offset", { ...lastPage, offset: "1" }],
    ["missing limit", { ...lastPage, limit: undefined }],
    ["non-positive limit", { ...lastPage, limit: 0 }],
    ["fractional limit", { ...lastPage, limit: 1.5 }],
    ["string limit", { ...lastPage, limit: "100" }],
    ["unsafe limit", { ...lastPage, limit: Number.MAX_SAFE_INTEGER + 1 }],
    ["non-array items", { ...lastPage, items: {} }],
    ["more items than limit", { ...lastPage, limit: 1, items: [{ id: "second" }, { id: "third" }] }],
    ["non-boolean hasMore", { ...lastPage, hasMore: "false" }],
    ["empty final page", { ...lastPage, items: [] }],
    ["empty page with a continuation", { ...lastPage, items: [], hasMore: true }],
  ];
  for (const [name, body] of invalidPages) {
    const { requests, loadChoices } = mockImporter({
      "/api/characters": { body: { items: [{ id: "first" }], offset: 0, limit: 100, hasMore: true } },
      "/api/characters?offset=1": { body },
      "/api/characters/personas/list": { body: [] },
    });
    await assert.rejects(loadChoices(), /페이지 응답이 올바르지 않습니다/, name);
    assert.deepEqual(requests, ["/api/characters", "/api/characters/personas/list", "/api/characters?offset=1"], name);
  }
});

test("invalid IDs and duplicates within or across pages reject the entire list", async () => {
  const invalidRows = [
    ["null row", [null]],
    ["missing ID", [{}]],
    ["non-string ID", [{ id: 42 }]],
    ["empty ID", [{ id: "" }]],
    ["blank ID", [{ id: "   " }]],
    ["duplicate within one page", [{ id: "second" }, { id: "second" }]],
    ["duplicate across pages", [{ id: "first" }]],
  ];
  for (const [name, items] of invalidRows) {
    const { loadChoices } = mockImporter({
      "/api/characters": { body: { items: [{ id: "first" }], offset: 0, limit: 100, hasMore: true } },
      "/api/characters?offset=1": { body: { items, offset: 1, limit: 100, hasMore: false } },
      "/api/characters/personas/list": { body: [] },
    });
    await assert.rejects(loadChoices(), /잘못되거나 중복된 ID/, name);
  }
});

test("a failed later page rejects the load instead of showing partial character choices", async () => {
  const responses = {
    "/api/characters": { body: { items: [{ id: "1" }], offset: 0, limit: 1, hasMore: true } },
    "/api/characters?offset=1": { body: { error: "Page unavailable" }, status: 503 },
    "/api/characters/personas/list": { body: [] },
  };
  const { requests, loadChoices } = mockImporter(responses);

  await assert.rejects(loadChoices(), { name: "MarinaraApiError", message: "Page unavailable", status: 503 });
  assert.deepEqual(requests.splice(0), ["/api/characters", "/api/characters/personas/list", "/api/characters?offset=1"]);

  responses["/api/characters?offset=1"] = {
    body: { items: [{ id: "2" }], offset: 1, limit: 1, hasMore: false },
  };
  assert.equal((await loadChoices()).characters.length, 2);
  assert.deepEqual(requests, ["/api/characters", "/api/characters/personas/list", "/api/characters?offset=1"]);
});

test("the 10,000th page is accepted only if it is the final page", async () => {
  const pageCap = 10_000;
  const responses = { "/api/characters/personas/list": { body: [] } };
  for (let offset = 0; offset < pageCap; offset++) {
    const path = offset === 0 ? "/api/characters" : `/api/characters?offset=${offset}`;
    responses[path] = { body: { items: [{ id: String(offset) }], offset, limit: 1, hasMore: true } };
  }
  const lastPath = `/api/characters?offset=${pageCap - 1}`;
  const { requests, loadChoices } = mockImporter(responses);

  await assert.rejects(loadChoices(), /10,000페이지를 초과했습니다/);
  assert.equal(requests.length, pageCap + 1);
  assert.equal(requests.at(-1), lastPath);

  requests.length = 0;
  responses[lastPath].body.hasMore = false;
  assert.equal((await loadChoices()).characters.length, pageCap);
  assert.equal(requests.length, pageCap + 1);
  assert.equal(requests.at(-1), lastPath);
});
