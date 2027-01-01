/**
 * Notion relation updater (formerly "relation batcher").
 *
 * pages.retrieve() returns at most 25 relation references. The property-item
 * endpoint paginates the full value. A pages.update() call REPLACES the array,
 * and a single request may set at most 100 related pages.
 *
 * Do not split a larger relation write across requests.
 */
const MAX_RELATIONS_PER_WRITE = 100;

function pageId(value) {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value)) {
    throw new Error("Expected a Notion page UUID; no relation update sent.");
  }
  const hex = value.replace(/-/g, "").toLowerCase();
  return hex.replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
}

function uniqueIds(ids) {
  if (!Array.isArray(ids)) throw new TypeError("Relation IDs must be an array.");
  return [...new Set(Array.from(ids, pageId))];
}

function sameSet(a, b) {
  const set = new Set(b);
  return a.length === b.length && a.every(id => set.has(id));
}

function findRelation(page, nameOrId) {
  if (!page || page.object !== "page" || !page.properties) {
    throw new Error("Could not read the page properties; no relation update sent.");
  }
  const prop = Object.hasOwn(page.properties, nameOrId)
    ? page.properties[nameOrId]
    : Object.values(page.properties).find(p => p && p.id === nameOrId);
  if (!prop || prop.type !== "relation" || typeof prop.id !== "string" ||
      !Array.isArray(prop.relation) || typeof prop.has_more !== "boolean") {
    throw new Error("Could not identify a complete relation property response; no relation update sent.");
  }
  const inline = uniqueIds(prop.relation.map(item => item.id));
  if (inline.length !== prop.relation.length) {
    throw new Error("Duplicate relation references in page response; no relation update sent.");
  }
  return { id: prop.id, inline, more: prop.has_more };
}

/** Read the full relation, never just the first (at most 25) inline references. */
async function readRelation(notion, targetPageId, propertyNameOrId) {
  const page = await notion.pages.retrieve({ page_id: targetPageId });
  const initial = findRelation(page, propertyNameOrId);
  const seenCursors = new Set();
  const existing = new Set();
  let cursor;

  for (;;) {
    const response = await notion.pages.properties.retrieve({
      page_id: targetPageId,
      property_id: initial.id,
      page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {})
    });
    if (!response || response.object !== "list" || response.type !== "property_item" ||
        !response.property_item || response.property_item.type !== "relation" ||
        response.property_item.id !== initial.id ||
        !Array.isArray(response.results) || typeof response.has_more !== "boolean") {
      throw new Error("Incomplete or unexpected relation response; no relation update sent.");
    }

    for (const item of response.results) {
      if (!item || item.object !== "property_item" || item.type !== "relation" ||
          item.id !== initial.id || !item.relation) {
        throw new Error("Invalid or incomplete relation item; no relation update sent.");
      }
      const id = pageId(item.relation.id);
      if (existing.has(id)) {
        throw new Error("Repeated relation reference during pagination; no relation update sent.");
      }
      existing.add(id);
    }

    if (!response.has_more) {
      if (response.next_cursor !== null) {
        throw new Error("Inconsistent final pagination cursor; no relation update sent.");
      }
      break;
    }

    if (typeof response.next_cursor !== "string" || !response.next_cursor ||
        seenCursors.has(response.next_cursor) || !response.results.length) {
      throw new Error("Incomplete or repeated pagination cursor; no relation update sent.");
    }
    cursor = response.next_cursor;
    seenCursors.add(cursor);
  }

  // Detect an incomplete or inconsistent read when it conflicts with the
  // inline response. There is no Notion compare-and-swap operation here.
  const ids = [...existing];
  if (initial.inline.some(id => !existing.has(id)) ||
      (!initial.more && !sameSet(initial.inline, ids)) ||
      (initial.more && ids.length <= initial.inline.length)) {
    throw new Error("Relation changed or was not read completely; no relation update sent.");
  }
  return { propertyId: initial.id, ids };
}

/**
 * Internal single-write operation. Reads must finish before any write.
 * Caller must verify integration permissions on both databases and make
 * sure other users/automations aren't editing this relation concurrently.
 * An apparently empty relation can indicate missing database access.
 */
async function changeRelations(notion, targetPageId, propertyNameOrId, ids, mode, options = {}) {
  const normalized = uniqueIds(ids);
  const snapshot = await readRelation(notion, targetPageId, propertyNameOrId);
  const desired = mode === "append"
    ? [...new Set([...snapshot.ids, ...normalized])]
    : normalized;

  if (sameSet(snapshot.ids, desired)) {
    return { changed: false, count: snapshot.ids.length };
  }
  if (desired.length > MAX_RELATIONS_PER_WRITE) {
    throw new Error("Target exceeds Notion's 100-relation write-request limit; no relation update sent. Use a junction database for larger datasets.");
  }
  if (snapshot.ids.length > MAX_RELATIONS_PER_WRITE) {
    throw new Error("Existing relation exceeds 100; refusing a change that cannot be restored in one API write.");
  }
  if (!snapshot.ids.length && options.allowEmptyExisting !== true) {
    throw new Error("Relation appears empty; verify access to the related database and that it is truly empty, then set allowEmptyExisting: true.");
  }

  // Re-read before writing to detect changes during the read or preparation.
  // Another write could still race after this check. Use a single writer.
  const latest = await readRelation(notion, targetPageId, snapshot.propertyId);
  if (latest.propertyId !== snapshot.propertyId || !sameSet(snapshot.ids, latest.ids)) {
    throw new Error("Relation changed since the initial read; no relation update sent.");
  }

  await notion.pages.update({
    page_id: targetPageId,
    properties: {
      [snapshot.propertyId]: { relation: desired.map(id => ({ id })) }
    }
  });

  // The update response itself can truncate long relations. Verify via
  // the complete endpoint. An ambiguous failure is not a reason to retry
  // a write automatically; inspect the page before attempting another write.
  const verified = await readRelation(notion, targetPageId, snapshot.propertyId);
  if (!sameSet(desired, verified.ids)) {
    throw new Error("Relation was updated but read-back differed. Inspect the live value; do not retry blindly.");
  }
  return { changed: true, count: verified.ids.length };
}

/** Append unique IDs without intentionally removing any existing links. */
async function appendRelations(notion, targetPageId, propertyNameOrId, ids, options) {
  return changeRelations(notion, targetPageId, propertyNameOrId, ids, "append", options);
}

/** Explicitly replace the relation with exactly these unique IDs. [] clears it. */
async function replaceRelations(notion, targetPageId, propertyNameOrId, ids, options) {
  return changeRelations(notion, targetPageId, propertyNameOrId, ids, "replace", options);
}

/**
 * Legacy alias: now append-only, not a destructive sync.
 * Uses NOTION_TOKEN, just as the earlier script did. Prefer appendRelations
 * with an explicit SDK client. Lazy import lets mock tests run without an SDK.
 */
async function batchSetRelation(targetPageId, propertyNameOrId, ids, options) {
  if (!process.env.NOTION_TOKEN) throw new Error("Set NOTION_TOKEN before using the legacy alias.");
  const { Client } = require("@notionhq/client");
  const notion = new Client({ auth: process.env.NOTION_TOKEN });
  return appendRelations(notion, targetPageId, propertyNameOrId, ids, options);
}

/** Validate all candidate pages or throw; never silently omit inaccessible IDs. */
async function filterValidIds(notion, ids) {
  const result = uniqueIds(ids);
  for (const id of result) {
    const page = await notion.pages.retrieve({ page_id: id });
    if (!page || page.object !== "page" || page.archived || page.in_trash ||
        pageId(page.id) !== id) {
      throw new Error("A candidate relation page is invalid, archived, or trash; no IDs were silently removed.");
    }
  }
  return result;
}

module.exports = {
  appendRelations,
  replaceRelations,
  batchSetRelation,
  filterValidIds
};
