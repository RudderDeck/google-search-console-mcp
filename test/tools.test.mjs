import assert from "node:assert/strict";
import test from "node:test";
import { callTool, getToolList, validateSiteUrl } from "../server/tools.mjs";

test("getToolList exposes all 20 unique tools with required metadata and annotations", () => {
  const tools = getToolList();
  assert.equal(tools.length, 20);

  const names = new Set();
  for (const tool of tools) {
    assert.equal(typeof tool.name, "string");
    assert.equal(names.has(tool.name), false, `Duplicate tool: ${tool.name}`);
    names.add(tool.name);
    assert.ok(tool.description.length > 10);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.annotations?.readOnlyHint, "boolean");
    assert.equal(typeof tool.annotations?.destructiveHint, "boolean");
  }

  const destructive = tools
    .filter((t) => t.annotations.destructiveHint)
    .map((t) => t.name)
    .sort();
  assert.deepEqual(destructive, ["delete_site", "delete_sitemap"]);
});

test("validateSiteUrl accepts both sc-domain and http/https properties", () => {
  assert.equal(validateSiteUrl("sc-domain:example.com"), "sc-domain:example.com");
  assert.equal(validateSiteUrl("https://www.example.com/"), "https://www.example.com/");
  assert.equal(validateSiteUrl("http://example.com"), "http://example.com");

  assert.throws(() => validateSiteUrl("sc-domain:invalid"), /domain property/);
  assert.throws(() => validateSiteUrl("ftp://example.com"), /http:\/\/ or https:\/\//);
  assert.throws(() => validateSiteUrl(""), /non-empty string/);
});

test("search_analytics merges shorthand filters and formats rows", async () => {
  let capturedBody = null;
  const client = {
    searchAnalytics: async (_siteUrl, body) => {
      capturedBody = body;
      return {
        rows: [
          { keys: ["hello"], clicks: 12, impressions: 100, ctr: 0.12, position: 3.456 },
        ],
      };
    },
  };

  const res = await callTool(
    "search_analytics",
    {
      siteUrl: "sc-domain:example.com",
      startDate: "2026-01-01",
      endDate: "2026-01-28",
      dimensions: ["query"],
      queryFilter: "hello",
      countryFilter: "USA",
      deviceFilter: "MOBILE",
    },
    client
  );

  assert.equal(capturedBody.dimensionFilterGroups.length, 1);
  assert.equal(capturedBody.dimensionFilterGroups[0].filters.length, 3);
  assert.equal(capturedBody.dimensionFilterGroups[0].filters[1].expression, "usa");
  assert.equal(res.rows[0].query, "hello");
  assert.equal(res.rows[0].ctrPercent, 12);
  assert.equal(res.rows[0].position, 3.46);
});

test("callTool validates inputs and rejects unknown tools", async () => {
  const client = {};
  await assert.rejects(
    () => callTool("nonexistent_tool", {}, client),
    (err) => err.code === "UNKNOWN_TOOL"
  );
  await assert.rejects(
    () => callTool("add_site", { siteUrl: "sc-domain:example.com" }, client),
    (err) => err.code === "INVALID_INPUT"
  );
  await assert.rejects(
    () =>
      callTool(
        "search_analytics",
        { siteUrl: "sc-domain:example.com", startDate: "2026-02-30" },
        client
      ),
    (err) => err.code === "INVALID_INPUT"
  );
  await assert.rejects(
    () =>
      callTool(
        "batch_inspect_urls",
        { siteUrl: "sc-domain:example.com", urls: [] },
        client
      ),
    (err) => err.code === "INVALID_INPUT"
  );
});
