const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { appendRelations, replaceRelations, batchSetRelation, filterValidIds } = require("./notion-relation-batcher");

const id = n => "00000000-0000-0000-0000-" + String(n).padStart(12, "0");
const ids = (start, count) => Array.from({ length: count }, (_, i) => id(start + i));
const pageId = id(1000);
const prop = "pr%3A";
const name = "Enrolled Employees";

function mock(initial = [], options = {}) {
  let state = [...initial];
  const writes = [];
  const cursors = [];
  let retrieves = 0;
  let relationRetrieves = 0;
  const client = {
    pages: {
      async retrieve({ page_id }) {
        if (page_id !== pageId) return { object: "page", id: page_id, archived: options.archivedCandidate || false };
        retrieves++;
        if (options.concurrentChange && retrieves === 2) state.push(id(900));
        return { object: "page", id: page_id, properties: {
          [name]: { id: prop, type: "relation", relation: state.slice(0, 25).map(id => ({ id })), has_more: state.length > 25 }
        }};
      },
      properties: {
        async retrieve({ page_id, property_id, start_cursor, page_size }) {
          assert.equal(page_id, pageId);
          assert.equal(property_id, prop);
          assert.equal(page_size, 100);
          relationRetrieves++;
          if (options.failRead && relationRetrieves === options.failRead) throw new Error("mock read failed");
          const offset = start_cursor === undefined ? 0 : Number(start_cursor);
          cursors.push(start_cursor);
          const next = offset + 25; // Simulate small paginated responses even for page_size 100.
          const has_more = next < state.length;
          const response = {
            object: "list", type: "property_item", has_more,
            next_cursor: has_more ? String(next) : null,
            property_item: { id: prop, type: "relation", relation: {} },
            results: state.slice(offset, next).map(id => ({ object: "property_item", type: "relation", id: prop, relation: { id } }))
          };
          if (options.badCursor && has_more) response.next_cursor = null;
          if (options.truncated && offset === 0) { response.has_more = false; response.next_cursor = null; }
          if (options.repeat && offset === 25) response.next_cursor = "25";
          return response;
        }
      },
      async update({ page_id, properties }) {
        assert.equal(page_id, pageId);
        const relation = properties[prop].relation.map(r => r.id);
        assert.ok(relation.length <= 100);
        writes.push(relation);
        state = options.discardUpdate ? relation.slice(0, 2) : relation;
        return { object: "page" };
      }
    }
  };
  return { client, writes, cursors, get state() { return state; } };
}

test("40 existing + 11 new: one write containing all 51, paginated read-back", async () => {
  const m = mock(ids(1, 40));
  assert.deepEqual(await appendRelations(m.client, pageId, name, ids(41, 11)), { changed: true, count: 51 });
  assert.deepEqual(m.writes, [ids(1, 51)]);
  assert.deepEqual(m.state, ids(1, 51));
  assert.ok(m.cursors.includes("50"));
});

test("101 target relations: refuses before any write", async () => {
  const m = mock(ids(1, 60));
  await assert.rejects(appendRelations(m.client, pageId, name, ids(61, 41)), /100-relation write-request limit/);
  assert.equal(m.writes.length, 0);
});

test("100 target relations: one complete write", async () => {
  const m = mock(ids(1, 90));
  assert.deepEqual(await appendRelations(m.client, pageId, name, ids(91, 10)), { changed: true, count: 100 });
  assert.deepEqual(m.writes, [ids(1, 100)]);
});

test("existing >100: no-op is allowed, changes are not", async () => {
  const m = mock(ids(1, 101));
  assert.deepEqual(await appendRelations(m.client, pageId, name, [id(1)]), { changed: false, count: 101 });
  await assert.rejects(replaceRelations(m.client, pageId, name, [id(1)]), /cannot be restored/);
  assert.equal(m.writes.length, 0);
});

test("missing, repeated, or prematurely ended cursor: refuses before write", async () => {
  for (const options of [{ badCursor: true }, { repeat: true }, { truncated: true }]) {
    const m = mock(ids(1, 70), options);
    await assert.rejects(appendRelations(m.client, pageId, name, [id(71)]), /no relation update sent/);
    assert.equal(m.writes.length, 0);
  }
});

test("failed second page read: refuses before write", async () => {
  const m = mock(ids(1, 40), { failRead: 2 });
  await assert.rejects(appendRelations(m.client, pageId, name, [id(41)]), /mock read failed/);
  assert.equal(m.writes.length, 0);
});

test("duplicate inputs and equivalent UUID formatting do not duplicate links", async () => {
  const m = mock(ids(1, 3));
  const fourth = id(4);
  await appendRelations(m.client, pageId, name, [id(1), fourth, fourth.replace(/-/g, "").toUpperCase()]);
  assert.deepEqual(m.writes, [ids(1, 4)]);
});

test("append of existing IDs is a no-op", async () => {
  const m = mock(ids(1, 40));
  assert.deepEqual(await appendRelations(m.client, pageId, prop, [id(35), id(1)]), { changed: false, count: 40 });
  assert.equal(m.writes.length, 0);
});

test("replacement is explicit and can clear a nonempty relation", async () => {
  const m = mock(ids(1, 4));
  assert.deepEqual(await replaceRelations(m.client, pageId, name, [id(3)]), { changed: true, count: 1 });
  assert.deepEqual(await replaceRelations(m.client, pageId, name, []), { changed: true, count: 0 });
  assert.deepEqual(m.writes, [[id(3)], []]);
});

test("replacement larger than 100 is rejected before any write", async () => {
  const m = mock(ids(1, 3));
  await assert.rejects(replaceRelations(m.client, pageId, name, ids(1, 101)), /100-relation/);
  assert.equal(m.writes.length, 0);
});

test("apparently empty relation requires explicit opt-in", async () => {
  const m = mock([]);
  await assert.rejects(appendRelations(m.client, pageId, name, [id(1)]), /verify access/);
  assert.equal(m.writes.length, 0);
  assert.deepEqual(await appendRelations(m.client, pageId, name, [id(1)], { allowEmptyExisting: true }), { changed: true, count: 1 });
  assert.deepEqual(m.writes, [[id(1)]]);
});

test("malformed ID aborts before writing", async () => {
  const m = mock([id(1)]);
  await assert.rejects(appendRelations(m.client, pageId, name, ["not-a-uuid"]), /Notion page UUID/);
  assert.equal(m.writes.length, 0);
});

test("pre-write change detected: abort without overwriting", async () => {
  const m = mock(ids(1, 40), { concurrentChange: true });
  await assert.rejects(appendRelations(m.client, pageId, name, [id(41)]), /Relation changed since/);
  assert.equal(m.writes.length, 0);
  assert.ok(m.state.includes(id(900)));
});

test("read-back mismatch fails without retrying the write", async () => {
  const m = mock(ids(1, 3), { discardUpdate: true });
  await assert.rejects(appendRelations(m.client, pageId, name, [id(4)]), /read-back differed/);
  assert.equal(m.writes.length, 1);
});

test("candidate-page validator throws rather than silently dropping unavailable IDs", async () => {
  const m = mock([], { archivedCandidate: true });
  await assert.rejects(filterValidIds(m.client, [id(1)]), /invalid, archived, or trash/);
  assert.equal(m.writes.length, 0);
});

test("legacy helper uses one safe append write", async () => {
  const m = mock(ids(1, 40));
  const oldLoad = Module._load;
  const oldToken = process.env.NOTION_TOKEN;
  process.env.NOTION_TOKEN = "mock-only";
  Module._load = function(request, ...args) {
    if (request === "@notionhq/client") {
      return { Client: function(opts) { assert.equal(opts.auth, "mock-only"); return m.client; } };
    }
    return oldLoad.call(this, request, ...args);
  };
  try {
    assert.deepEqual(await batchSetRelation(pageId, name, ids(41, 11)), { changed: true, count: 51 });
    assert.deepEqual(m.writes, [ids(1, 51)]);
  } finally {
    Module._load = oldLoad;
    if (oldToken === undefined) delete process.env.NOTION_TOKEN;
    else process.env.NOTION_TOKEN = oldToken;
  }
});
