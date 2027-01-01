# Notion Relation Limit Fix — Safe Relation Updater

**Important correction (2027-01-01): do not run the earlier batcher.** Splitting a relation into consecutive updates does not append links. The old helper replaced existing links on its first write and then reused a truncated page response; a 51-ID example could finish with only 26 links. This is a code-level risk, not evidence that a particular user lost data. Existing page relations should be checked before re-running an older sync.

## Understand the limits

- [Retrieve a page](https://developers.notion.com/reference/retrieve-a-page) can return at most **25 relation references** in its page response. When more exist, use the [page property item endpoint](https://developers.notion.com/reference/retrieve-a-page-property) and follow its pagination.
- The [request size limit](https://developers.notion.com/reference/request-limits) for setting a relation is **100 related pages per request**, not a 100-related-page property capacity. Every relation write replaces its array; multiple writes cannot append a bigger array. Rate limits (HTTP 429) are separate from request size limits.
- The [relation property documentation](https://developers.notion.com/reference/page-property-values#relation) explains the permission requirement: share the related database as well as the source database with the integration. Missing access can appear as an empty relation.

This revised utility reads every existing relation reference, deduplicates IDs, detects incomplete or inconsistent results, and makes at most one replacement write. It refuses changes requiring a target array larger than 100, and refuses to modify an existing array of more than 100 because it cannot restore it in a single write. A no-op requires no write.

## Usage

Requires Node.js 18+ and a compatible version of the official Notion JavaScript SDK. Install the SDK in your own project:

```sh
npm install @notionhq/client
```

Set your `NOTION_TOKEN` environment variable before running your program. Do not hard-code your token. Copy `notion-relation-batcher.js` into your project and choose a method by intent:

```js
const { Client } = require("@notionhq/client");
const { appendRelations, replaceRelations } = require("./notion-relation-batcher");

const notion = new Client({ auth: process.env.NOTION_TOKEN });
const pageId = "your-page-uuid";
const propertyName = "Enrolled Employees";
const ids = ["a1b2c3d4-e5f6-7890-abcd-ef1234567890"];

async function main() {
  // Append without intentionally deleting existing links.
  const result = await appendRelations(notion, pageId, propertyName, ids);
  console.log(result); // { changed: true, count: ... } or { changed: false, count: ... }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
```

Use `replaceRelations(notion, pageId, propertyName, ids)` **only when you intend to remove every existing relation not in the supplied list**. An empty list explicitly clears a nonempty relation. The property name or its API property ID may be supplied.

If the relation appears empty, first confirm in Notion that it really is empty and that the integration has full access to both databases. Only then pass `{ allowEmptyExisting: true }` as the optional fifth argument to either method.

The legacy call `batchSetRelation(pageId, propertyName, ids)` still uses `NOTION_TOKEN` but is now append-only. It does not perform a destructive sync. Switch to `replaceRelations` to explicitly replace a relation. If an otherwise safe update starts from a confirmed empty value, use the same options object as its fourth argument. The optional `filterValidIds(notion, ids)` helper now validates all candidate pages and fails if any are inaccessible or archived, instead of quietly dropping them.

## Safety and limitations

- Back up the original relation values and test on a duplicate page first. Confirm the integration can access the complete linked database. An API-only read cannot independently prove that every linked page is visible to the integration.
- Use one writer at a time. The helper checks the complete value before writing and verifies it again afterward, but this is not an atomic compare-and-swap operation; another user or automation can edit the relation between read and write.
- If a write errors or read-back does not match, inspect the actual stored relation before retrying. The helper itself does not issue a second write. The SDK may have its own transport retries.
- For new relationships requiring more than 100 IDs, consider a junction database (one connecting record per relationship) or another schema that avoids direct oversized arrays. Do not rely on API write batches to exceed a request limit. This utility does not restructure or migrate a database automatically.

## Tests

No credentials, SDK installation, Notion pages, or network connection are required for the mock regression tests:

```sh
node --test notion-relation-batcher.test.js
```

Tests cover complete paginated reads, the 51-link regression, 100/101 boundaries, no-op and duplicate inputs, failed pagination, explicit replacement, stale snapshots, permission guard, read-back mismatch, and legacy invocation.

## Full documentation & structural alternatives

See the companion Grid & Formula guide:
[Notion Relation Limit Exceeded Error: 3 Fixes That Work](https://gridandformula.com/fix-notion-relation-limit-exceeded-error-instantly).

The technical correction above applies to earlier versions of the guide as well as the script.
