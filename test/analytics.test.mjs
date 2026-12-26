import assert from "node:assert/strict";
import test from "node:test";
import {
  batchInspectUrls,
  brandSplit,
  comparePeriods,
  detectContentDecay,
  detectQuickWins,
  detectTrafficDrops,
  diagnoseSite,
  expectedCtrForPosition,
  findCannibalization,
  findCtrOpportunities,
  getDefaultDateRange,
  multiSiteOverview,
  shiftDate,
} from "../server/analytics.mjs";

const TODAY = "2026-04-10";

test("date helpers compute deterministic UTC ranges ending 3 days ago", () => {
  assert.deepEqual(getDefaultDateRange(28, 3, TODAY), {
    startDate: "2026-03-11",
    endDate: "2026-04-07",
  });
  assert.equal(shiftDate("2026-03-01", -1), "2026-02-28");
  assert.ok(expectedCtrForPosition(1) > expectedCtrForPosition(3));
  assert.ok(expectedCtrForPosition(3) > expectedCtrForPosition(10));
});

test("batchInspectUrls runs with bounded concurrency and isolates per-URL errors", async () => {
  const client = {
    inspectUrl: async ({ inspectionUrl }) => {
      if (inspectionUrl.includes("fail")) {
        throw new Error("Quota exceeded");
      }
      return {
        inspectionResult: {
          indexStatusResult: {
            verdict: "PASS",
            coverageState: "Submitted and indexed",
            lastCrawlTime: "2026-04-01T00:00:00Z",
          },
        },
      };
    },
  };

  const res = await batchInspectUrls(client, {
    siteUrl: "sc-domain:example.com",
    urls: [
      "https://example.com/a",
      "https://example.com/fail",
      "https://example.com/b",
    ],
    concurrency: 2,
  });

  assert.equal(res.totalUrls, 3);
  assert.equal(res.succeeded, 2);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.verdictCounts, { PASS: 2, ERROR: 1 });
  assert.equal(res.results[1].ok, false);
  assert.match(res.results[1].error, /Quota exceeded/);
});

test("comparePeriods computes totals, deltas, gainers, and losers", async () => {
  let call = 0;
  const client = {
    searchAnalytics: async () => {
      call += 1;
      if (call === 1) {
        return {
          rows: [
            { keys: ["q-up"], clicks: 80, impressions: 1000, ctr: 0.08, position: 3 },
            { keys: ["q-down"], clicks: 20, impressions: 500, ctr: 0.04, position: 8 },
          ],
        };
      }
      return {
        rows: [
          { keys: ["q-up"], clicks: 40, impressions: 800, ctr: 0.05, position: 5 },
          { keys: ["q-down"], clicks: 50, impressions: 700, ctr: 0.07, position: 4 },
        ],
      };
    },
  };

  const res = await comparePeriods(client, {
    siteUrl: "sc-domain:example.com",
    days: 28,
    dimension: "query",
    today: TODAY,
  });

  assert.equal(res.currentPeriod.totalClicks, 100);
  assert.equal(res.previousPeriod.totalClicks, 90);
  assert.equal(res.deltas.clicksDelta, 10);
  assert.equal(res.topGainers[0].query, "q-up");
  assert.equal(res.topGainers[0].clicksDelta, 40);
  assert.equal(res.topLosers[0].query, "q-down");
  assert.equal(res.topLosers[0].clicksDelta, -30);
});

test("findCtrOpportunities and detectQuickWins score and sort candidates", async () => {
  const client = {
    searchAnalytics: async () => ({
      rows: [
        { keys: ["low-ctr"], clicks: 5, impressions: 1000, ctr: 0.005, position: 2 },
        { keys: ["good-ctr"], clicks: 200, impressions: 1000, ctr: 0.2, position: 2 },
        { keys: ["striking-1"], clicks: 30, impressions: 1200, ctr: 0.025, position: 5 },
        { keys: ["striking-2"], clicks: 10, impressions: 500, ctr: 0.02, position: 14 },
      ],
    }),
  };

  const ctr = await findCtrOpportunities(client, {
    siteUrl: "sc-domain:example.com",
    minImpressions: 100,
    maxPosition: 10,
    today: TODAY,
  });
  assert.equal(ctr.opportunities.length, 2);
  assert.equal(ctr.opportunities[0].query, "low-ctr");
  assert.ok(ctr.opportunities[0].estimatedMissedClicks > 100);

  const wins = await detectQuickWins(client, {
    siteUrl: "sc-domain:example.com",
    today: TODAY,
  });
  assert.equal(wins.quickWins.length, 2);
  assert.equal(wins.quickWins[0].query, "striking-1");
});

test("findCannibalization flags queries split across multiple URLs", async () => {
  const client = {
    searchAnalytics: async () => ({
      rows: [
        { keys: ["seo guide", "https://example.com/a"], clicks: 50, impressions: 700, ctr: 0.07, position: 3 },
        { keys: ["seo guide", "https://example.com/b"], clicks: 20, impressions: 300, ctr: 0.06, position: 6 },
        { keys: ["unique", "https://example.com/c"], clicks: 10, impressions: 500, ctr: 0.02, position: 5 },
      ],
    }),
  };

  const res = await findCannibalization(client, {
    siteUrl: "sc-domain:example.com",
    today: TODAY,
  });

  assert.equal(res.totalFlaggedQueries, 1);
  assert.equal(res.cannibalization[0].query, "seo guide");
  assert.equal(res.cannibalization[0].competingPageCount, 2);
  assert.equal(res.cannibalization[0].secondaryImpressionSharePercent, 30);
});

test("detectContentDecay identifies pages dropping significantly from baseline", async () => {
  let call = 0;
  const client = {
    searchAnalytics: async () => {
      call += 1;
      if (call === 1) {
        return {
          rows: [
            { keys: ["https://example.com/old"], clicks: 20, impressions: 400, position: 12 },
            { keys: ["https://example.com/stable"], clicks: 100, impressions: 1000, position: 3 },
          ],
        };
      }
      return {
        rows: [
          { keys: ["https://example.com/old"], clicks: 100, impressions: 1200, position: 4 },
          { keys: ["https://example.com/stable"], clicks: 105, impressions: 1000, position: 3 },
        ],
      };
    },
  };

  const res = await detectContentDecay(client, {
    siteUrl: "sc-domain:example.com",
    today: TODAY,
  });
  assert.equal(res.totalDecayingPages, 1);
  assert.equal(res.decayingPages[0].page, "https://example.com/old");
  assert.equal(res.decayingPages[0].clicksLost, 80);
  assert.equal(res.decayingPages[0].dropPercent, 80);
});

test("detectTrafficDrops detects recent drop and attaches page/query breakdown", async () => {
  const dailyRows = [];
  for (let i = 0; i < 28; i += 1) {
    const date = shiftDate("2026-03-11", i);
    const clicks = i >= 21 ? 40 : 100;
    dailyRows.push({
      keys: [date],
      clicks,
      impressions: clicks * 10,
      ctr: 0.1,
      position: 5,
    });
  }

  const client = {
    searchAnalytics: async (_siteUrl, body) => {
      if (body.dimensions?.[0] === "date") {
        return { rows: dailyRows };
      }
      return {
        rows: [{ keys: ["https://example.com/dropped"], clicks: 10, impressions: 100, position: 9 }],
      };
    },
  };

  const res = await detectTrafficDrops(client, {
    siteUrl: "sc-domain:example.com",
    lookbackDays: 28,
    includeBreakdown: true,
    today: TODAY,
  });

  assert.equal(res.dropDetected, true);
  assert.equal(res.severity, "high");
  assert.ok(res.anomalies.length > 0);
  assert.ok(Array.isArray(res.topDecliningPages));
  assert.ok(Array.isArray(res.topDecliningQueries));
});

test("brandSplit classifies substring and regex brand terms", async () => {
  const client = {
    searchAnalytics: async () => ({
      rows: [
        { keys: ["acme login"], clicks: 60, impressions: 200, position: 1 },
        { keys: ["acme corp pricing"], clicks: 40, impressions: 200, position: 1.5 },
        { keys: ["best seo plugin"], clicks: 50, impressions: 1000, position: 4 },
      ],
    }),
  };

  const res = await brandSplit(client, {
    siteUrl: "sc-domain:example.com",
    brandTerms: ["acme", "/acme\\s+corp/i"],
    today: TODAY,
  });

  assert.equal(res.branded.totalClicks, 100);
  assert.equal(res.nonBranded.totalClicks, 50);
  assert.equal(res.branded.clickSharePercent, 66.67);
  assert.equal(res.nonBranded.clickSharePercent, 33.33);
});

test("diagnoseSite survives partial API failures and returns prioritized issues", async () => {
  const client = {
    getSite: async () => ({ siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" }),
    listSitemaps: async () => ({ sitemap: [] }),
    searchAnalytics: async () => {
      throw new Error("Transient 503");
    },
  };

  const res = await diagnoseSite(client, {
    siteUrl: "sc-domain:example.com",
    today: TODAY,
  });

  assert.equal(res.permissionLevel, "siteOwner");
  assert.equal(res.sitemapSummary.count, 0);
  assert.equal(res.issues[0].severity, "high");
  assert.equal(res.issues[0].area, "sitemaps");
  assert.ok(res.partialErrors?.performance);
});

test("multiSiteOverview aggregates totals across multiple properties", async () => {
  const client = {
    listSites: async () => ({
      siteEntry: [
        { siteUrl: "sc-domain:one.com" },
        { siteUrl: "https://two.com/" },
      ],
    }),
    searchAnalytics: async (siteUrl) => ({
      rows: [
        {
          clicks: siteUrl.includes("one.com") ? 120 : 80,
          impressions: 1000,
          position: 5,
        },
      ],
    }),
  };

  const res = await multiSiteOverview(client, { days: 28, today: TODAY });
  assert.equal(res.totalSites, 2);
  assert.equal(res.portfolioClicks, 200);
  assert.equal(res.sites[0].siteUrl, "sc-domain:one.com");
});
