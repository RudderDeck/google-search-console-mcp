import assert from "node:assert/strict";
import test from "node:test";
import { GscApiError } from "../server/auth.mjs";
import {
  DEFAULT_INSPECTION_BASE_URL,
  DEFAULT_WEBMASTERS_BASE_URL,
  GscClient,
} from "../server/client.mjs";

function makeResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body === null ? "" : JSON.stringify(body)),
  };
}

test("GscClient encodes sc-domain and URL-prefix siteUrls across all 10 REST endpoints", async () => {
  const calls = [];
  const client = new GscClient({
    accessToken: "ya29.test-token",
    disableAdc: true,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (init.method === "PUT" || init.method === "DELETE") {
        return makeResponse(null, 204);
      }
      return makeResponse({ ok: true });
    },
  });

  await client.listSites();
  await client.getSite("sc-domain:example.com");
  await client.addSite("https://www.example.com/");
  await client.deleteSite("https://www.example.com/");
  await client.listSitemaps("sc-domain:example.com", {
    sitemapIndex: "https://example.com/index.xml",
  });
  await client.getSitemap("https://example.com/", "https://example.com/sitemap.xml");
  await client.submitSitemap("sc-domain:example.com", "https://example.com/sitemap.xml");
  await client.deleteSitemap("sc-domain:example.com", "https://example.com/sitemap.xml");
  await client.searchAnalytics("sc-domain:example.com", {
    startDate: "2026-01-01",
    endDate: "2026-01-28",
  });
  await client.inspectUrl({
    siteUrl: "sc-domain:example.com",
    inspectionUrl: "https://example.com/page",
  });

  assert.equal(calls.length, 10);
  assert.equal(calls[0].url, `${DEFAULT_WEBMASTERS_BASE_URL}/sites`);
  assert.equal(calls[0].headers.Authorization, "Bearer ya29.test-token");

  assert.equal(
    calls[1].url,
    `${DEFAULT_WEBMASTERS_BASE_URL}/sites/sc-domain%3Aexample.com`
  );
  assert.equal(calls[2].method, "PUT");
  assert.equal(
    calls[2].url,
    `${DEFAULT_WEBMASTERS_BASE_URL}/sites/https%3A%2F%2Fwww.example.com%2F`
  );
  assert.equal(calls[3].method, "DELETE");

  assert.equal(
    calls[4].url,
    `${DEFAULT_WEBMASTERS_BASE_URL}/sites/sc-domain%3Aexample.com/sitemaps?sitemapIndex=https%3A%2F%2Fexample.com%2Findex.xml`
  );
  assert.equal(
    calls[5].url,
    `${DEFAULT_WEBMASTERS_BASE_URL}/sites/https%3A%2F%2Fexample.com%2F/sitemaps/https%3A%2F%2Fexample.com%2Fsitemap.xml`
  );
  assert.equal(calls[6].method, "PUT");
  assert.equal(calls[7].method, "DELETE");

  assert.equal(
    calls[8].url,
    `${DEFAULT_WEBMASTERS_BASE_URL}/sites/sc-domain%3Aexample.com/searchAnalytics/query`
  );
  assert.equal(calls[8].method, "POST");

  assert.equal(
    calls[9].url,
    `${DEFAULT_INSPECTION_BASE_URL}/urlInspection/index:inspect`
  );
  assert.deepEqual(JSON.parse(calls[9].body), {
    siteUrl: "sc-domain:example.com",
    inspectionUrl: "https://example.com/page",
    languageCode: "en-US",
  });
});

test("GscClient retries once on HTTP 401 when auth provider can refresh", async () => {
  let tokenCalls = 0;
  let apiCalls = 0;
  let invalidated = false;

  const authProvider = {
    getAccessToken: async () => {
      tokenCalls += 1;
      return `ya29.tok-${tokenCalls}`;
    },
    getSecretsForRedaction: () => [],
    canRefresh: () => true,
    invalidateToken: () => {
      invalidated = true;
    },
  };

  const client = new GscClient({
    authProvider,
    fetchImpl: async (_url, init) => {
      apiCalls += 1;
      if (apiCalls === 1) {
        assert.equal(init.headers.Authorization, "Bearer ya29.tok-1");
        return makeResponse({ error: { message: "Invalid Credentials" } }, 401);
      }
      assert.equal(init.headers.Authorization, "Bearer ya29.tok-2");
      return makeResponse({ siteEntry: [] }, 200);
    },
  });

  const res = await client.listSites();
  assert.deepEqual(res, { siteEntry: [] });
  assert.equal(invalidated, true);
  assert.equal(apiCalls, 2);
});

test("GscClient surfaces structured Google API errors with redacted secrets", async () => {
  const client = new GscClient({
    accessToken: "ya29.very-secret-tok",
    disableAdc: true,
    fetchImpl: async () =>
      makeResponse(
        {
          error: {
            code: 403,
            message: "User lacks access with token ya29.very-secret-tok",
            errors: [{ reason: "forbidden" }],
          },
        },
        403
      ),
  });

  await assert.rejects(
    () => client.getSite("sc-domain:example.com"),
    (err) => {
      assert.ok(err instanceof GscApiError);
      assert.equal(err.status, 403);
      assert.equal(err.reason, "forbidden");
      assert.equal(err.method, "sites.get");
      assert.equal(err.message.includes("ya29.very-secret-tok"), false);
      return true;
    }
  );
});
