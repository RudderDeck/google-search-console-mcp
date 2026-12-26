import { GscApiError } from "./auth.mjs";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function parseIsoUtc(isoDate) {
  if (!ISO_DATE_RE.test(isoDate)) {
    throw new GscApiError(`Invalid date format "${isoDate}". Expected YYYY-MM-DD.`, {
      code: "INVALID_INPUT",
    });
  }
  const [y, m, d] = isoDate.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function toIsoUtc(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * Shift an ISO YYYY-MM-DD date by deltaDays in UTC.
 *
 * @param {string} isoDate
 * @param {number} deltaDays
 * @returns {string}
 */
export function shiftDate(isoDate, deltaDays) {
  const dt = parseIsoUtc(isoDate);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return toIsoUtc(dt);
}

/**
 * Compute default UTC date range ending `lagDays` before `today` (GSC lags 2-3 days).
 *
 * @param {number} [days=28]
 * @param {number} [lagDays=3]
 * @param {Date | string} [today=new Date()]
 * @returns {{ startDate: string, endDate: string }}
 */
export function getDefaultDateRange(days = 28, lagDays = 3, today = new Date()) {
  const base =
    today instanceof Date
      ? new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
      : parseIsoUtc(String(today).slice(0, 10));
  base.setUTCDate(base.getUTCDate() - lagDays);
  const endDate = toIsoUtc(base);
  const startDate = shiftDate(endDate, -(days - 1));
  return { startDate, endDate };
}

/**
 * Approximate organic SERP CTR benchmark curve by average ranking position.
 *
 * @param {number} position
 * @returns {number} Fractional CTR (0..1)
 */
export function expectedCtrForPosition(position) {
  if (!Number.isFinite(position) || position <= 0) return 0;
  if (position <= 1) return 0.28;
  const curve = [
    [1, 0.28],
    [2, 0.15],
    [3, 0.1],
    [4, 0.075],
    [5, 0.055],
    [6, 0.045],
    [7, 0.036],
    [8, 0.03],
    [9, 0.025],
    [10, 0.02],
    [20, 0.012],
  ];
  for (let i = 1; i < curve.length; i += 1) {
    const [p1, c1] = curve[i - 1];
    const [p2, c2] = curve[i];
    if (position <= p2) {
      const t = (position - p1) / (p2 - p1);
      return c1 + t * (c2 - c1);
    }
  }
  return 0.005;
}

/**
 * Summarize an array of Search Analytics rows into totals and impression-weighted averages.
 *
 * @param {Array<object>} rows
 */
export function summarizeRows(rows = []) {
  let totalClicks = 0;
  let totalImpressions = 0;
  let weightedPositionSum = 0;

  for (const row of rows) {
    const clicks = Number(row?.clicks ?? 0);
    const impressions = Number(row?.impressions ?? 0);
    const position = Number(row?.position ?? 0);
    totalClicks += clicks;
    totalImpressions += impressions;
    weightedPositionSum += position * impressions;
  }

  const avgCtr = totalImpressions > 0 ? totalClicks / totalImpressions : 0;
  const avgPosition = totalImpressions > 0 ? weightedPositionSum / totalImpressions : 0;

  return {
    totalClicks: round(totalClicks, 2),
    totalImpressions: Math.round(totalImpressions),
    avgCtr: round(avgCtr, 4),
    avgCtrPercent: round(avgCtr * 100, 2),
    avgPosition: round(avgPosition, 2),
    rowCount: rows.length,
  };
}

/**
 * Format a Search Analytics row with named dimension properties and rounded metrics.
 *
 * @param {object} row
 * @param {string[]} [dimensions]
 */
export function formatRow(row, dimensions = []) {
  const out = {};
  const keys = Array.isArray(row?.keys) ? row.keys : [];
  dimensions.forEach((dim, idx) => {
    out[dim] = keys[idx] ?? null;
  });
  const clicks = Number(row?.clicks ?? 0);
  const impressions = Number(row?.impressions ?? 0);
  const ctr = Number(row?.ctr ?? (impressions > 0 ? clicks / impressions : 0));
  const position = Number(row?.position ?? 0);
  out.clicks = round(clicks, 2);
  out.impressions = Math.round(impressions);
  out.ctr = round(ctr, 4);
  out.ctrPercent = round(ctr * 100, 2);
  out.position = round(position, 2);
  return out;
}

function pctChange(current, previous) {
  if (previous === 0) {
    return current === 0 ? 0 : null;
  }
  return round(((current - previous) / previous) * 100, 2);
}

function diffSummary(current, previous) {
  return {
    clicksDelta: round(current.totalClicks - previous.totalClicks, 2),
    clicksChangePercent: pctChange(current.totalClicks, previous.totalClicks),
    impressionsDelta: current.totalImpressions - previous.totalImpressions,
    impressionsChangePercent: pctChange(
      current.totalImpressions,
      previous.totalImpressions
    ),
    ctrDeltaPercentPoints: round(current.avgCtrPercent - previous.avgCtrPercent, 2),
    positionDelta: round(current.avgPosition - previous.avgPosition, 2),
  };
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  });

  await Promise.all(runners);
  return results;
}

function normalizeInspectionResult(url, raw) {
  const res = raw?.inspectionResult ?? {};
  const index = res.indexStatusResult ?? {};
  const rich = res.richResultsResult ?? {};
  const mobile = res.mobileUsabilityResult ?? {};
  return {
    url,
    ok: true,
    verdict: index.verdict ?? "UNKNOWN",
    coverageState: index.coverageState ?? null,
    indexingState: index.indexingState ?? null,
    robotsTxtState: index.robotsTxtState ?? null,
    pageFetchState: index.pageFetchState ?? null,
    lastCrawlTime: index.lastCrawlTime ?? null,
    googleCanonical: index.googleCanonical ?? null,
    userCanonical: index.userCanonical ?? null,
    crawledAs: index.crawledAs ?? null,
    mobileVerdict: mobile.verdict ?? null,
    richResultsVerdict: rich.verdict ?? null,
    inspectionResultLink: res.inspectionResultLink ?? null,
  };
}

/**
 * 1. Batch inspect up to 50 URLs with bounded concurrency and per-URL error isolation.
 */
export async function batchInspectUrls(
  client,
  { siteUrl, urls, languageCode = "en-US", concurrency = 3 }
) {
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > 50) {
    throw new GscApiError(
      'Parameter "urls" must contain between 1 and 50 URLs per batch.',
      { code: "INVALID_INPUT" }
    );
  }
  const safeConcurrency = Math.max(1, Math.min(5, Math.floor(concurrency || 3)));

  const results = await mapWithConcurrency(urls, safeConcurrency, async (inspectionUrl) => {
    try {
      const raw = await client.inspectUrl({ siteUrl, inspectionUrl, languageCode });
      return normalizeInspectionResult(inspectionUrl, raw);
    } catch (err) {
      return {
        url: inspectionUrl,
        ok: false,
        verdict: "ERROR",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  const verdictCounts = {};
  let errorCount = 0;
  for (const item of results) {
    if (!item.ok) errorCount += 1;
    verdictCounts[item.verdict] = (verdictCounts[item.verdict] ?? 0) + 1;
  }

  return {
    siteUrl,
    totalUrls: results.length,
    succeeded: results.length - errorCount,
    failed: errorCount,
    verdictCounts,
    results,
  };
}

/**
 * 2. Compare search performance between two date periods (site-wide or by dimension).
 */
export async function comparePeriods(
  client,
  {
    siteUrl,
    currentStartDate,
    currentEndDate,
    previousStartDate,
    previousEndDate,
    days = 28,
    dimension,
    searchType = "web",
    rowLimit = 1000,
    limit = 20,
    today,
  }
) {
  const defaults = getDefaultDateRange(days, 3, today);
  const currEnd = currentEndDate || defaults.endDate;
  const currStart = currentStartDate || shiftDate(currEnd, -(days - 1));
  const spanDays =
    Math.round((parseIsoUtc(currEnd) - parseIsoUtc(currStart)) / 86_400_000) + 1;
  const prevEnd = previousEndDate || shiftDate(currStart, -1);
  const prevStart = previousStartDate || shiftDate(prevEnd, -(spanDays - 1));

  const dims = dimension ? [dimension] : [];
  const baseBody = {
    type: searchType,
    rowLimit: dims.length > 0 ? rowLimit : 1,
    ...(dims.length > 0 ? { dimensions: dims } : {}),
  };

  const [currRes, prevRes] = await Promise.all([
    client.searchAnalytics(siteUrl, {
      ...baseBody,
      startDate: currStart,
      endDate: currEnd,
    }),
    client.searchAnalytics(siteUrl, {
      ...baseBody,
      startDate: prevStart,
      endDate: prevEnd,
    }),
  ]);

  const currRows = Array.isArray(currRes?.rows) ? currRes.rows : [];
  const prevRows = Array.isArray(prevRes?.rows) ? prevRes.rows : [];

  const currentSummary = summarizeRows(currRows);
  const previousSummary = summarizeRows(prevRows);

  const output = {
    siteUrl,
    searchType,
    currentPeriod: { startDate: currStart, endDate: currEnd, ...currentSummary },
    previousPeriod: { startDate: prevStart, endDate: prevEnd, ...previousSummary },
    deltas: diffSummary(currentSummary, previousSummary),
  };

  if (dimension) {
    const map = new Map();
    for (const row of currRows) {
      const key = row.keys?.[0] ?? "";
      map.set(key, { key, curr: row, prev: null });
    }
    for (const row of prevRows) {
      const key = row.keys?.[0] ?? "";
      const existing = map.get(key) ?? { key, curr: null, prev: null };
      existing.prev = row;
      map.set(key, existing);
    }

    const comparisons = [];
    for (const entry of map.values()) {
      const cClicks = Number(entry.curr?.clicks ?? 0);
      const pClicks = Number(entry.prev?.clicks ?? 0);
      const cImp = Number(entry.curr?.impressions ?? 0);
      const pImp = Number(entry.prev?.impressions ?? 0);
      const cPos = Number(entry.curr?.position ?? 0);
      const pPos = Number(entry.prev?.position ?? 0);
      comparisons.push({
        [dimension]: entry.key,
        currentClicks: round(cClicks, 2),
        previousClicks: round(pClicks, 2),
        clicksDelta: round(cClicks - pClicks, 2),
        clicksChangePercent: pctChange(cClicks, pClicks),
        currentImpressions: Math.round(cImp),
        previousImpressions: Math.round(pImp),
        impressionsDelta: Math.round(cImp - pImp),
        currentPosition: round(cPos, 2),
        previousPosition: round(pPos, 2),
        positionDelta: round(cPos - pPos, 2),
      });
    }

    output.dimension = dimension;
    output.topGainers = [...comparisons]
      .filter((r) => r.clicksDelta > 0)
      .sort((a, b) => b.clicksDelta - a.clicksDelta)
      .slice(0, limit);
    output.topLosers = [...comparisons]
      .filter((r) => r.clicksDelta < 0)
      .sort((a, b) => a.clicksDelta - b.clicksDelta)
      .slice(0, limit);
  }

  return output;
}

/**
 * 3. Find high-impression queries or pages with below-benchmark CTR.
 */
export async function findCtrOpportunities(
  client,
  {
    siteUrl,
    startDate,
    endDate,
    dimension = "query",
    minImpressions = 100,
    maxPosition = 10,
    minCtrGapRatio = 0.25,
    searchType = "web",
    rowLimit = 1000,
    limit = 25,
    today,
  }
) {
  const defaults = getDefaultDateRange(28, 3, today);
  const start = startDate || defaults.startDate;
  const end = endDate || defaults.endDate;

  const res = await client.searchAnalytics(siteUrl, {
    startDate: start,
    endDate: end,
    dimensions: [dimension],
    type: searchType,
    rowLimit,
  });

  const rows = Array.isArray(res?.rows) ? res.rows : [];
  const opportunities = [];

  for (const row of rows) {
    const impressions = Number(row.impressions ?? 0);
    const clicks = Number(row.clicks ?? 0);
    const position = Number(row.position ?? 0);
    if (impressions < minImpressions || position <= 0 || position > maxPosition) {
      continue;
    }

    const actualCtr = impressions > 0 ? clicks / impressions : 0;
    const expectedCtr = expectedCtrForPosition(position);
    const gap = expectedCtr - actualCtr;
    if (gap <= 0 || expectedCtr <= 0) continue;
    if (gap / expectedCtr < minCtrGapRatio) continue;

    const estimatedMissedClicks = round(impressions * gap, 1);
    opportunities.push({
      [dimension]: row.keys?.[0] ?? "",
      clicks: round(clicks, 2),
      impressions: Math.round(impressions),
      position: round(position, 2),
      actualCtrPercent: round(actualCtr * 100, 2),
      expectedCtrPercent: round(expectedCtr * 100, 2),
      ctrGapPercentPoints: round(gap * 100, 2),
      estimatedMissedClicks,
    });
  }

  opportunities.sort((a, b) => b.estimatedMissedClicks - a.estimatedMissedClicks);

  return {
    siteUrl,
    dateRange: { startDate: start, endDate: end },
    dimension,
    totalCandidates: opportunities.length,
    opportunities: opportunities.slice(0, limit),
  };
}

/**
 * 4. Detect "striking distance" quick wins (default positions 4-20 with meaningful impressions).
 */
export async function detectQuickWins(
  client,
  {
    siteUrl,
    startDate,
    endDate,
    dimension = "query",
    minPosition = 4,
    maxPosition = 20,
    minImpressions = 100,
    searchType = "web",
    rowLimit = 1000,
    limit = 25,
    today,
  }
) {
  const defaults = getDefaultDateRange(28, 3, today);
  const start = startDate || defaults.startDate;
  const end = endDate || defaults.endDate;

  const res = await client.searchAnalytics(siteUrl, {
    startDate: start,
    endDate: end,
    dimensions: [dimension],
    type: searchType,
    rowLimit,
  });

  const rows = Array.isArray(res?.rows) ? res.rows : [];
  const quickWins = [];

  for (const row of rows) {
    const impressions = Number(row.impressions ?? 0);
    const clicks = Number(row.clicks ?? 0);
    const position = Number(row.position ?? 0);
    if (
      impressions < minImpressions ||
      position < minPosition ||
      position > maxPosition
    ) {
      continue;
    }

    const ctr = impressions > 0 ? clicks / impressions : 0;
    const proximityWeight = 1 / Math.max(1, position - 2);
    const opportunityScore = round(impressions * proximityWeight, 1);
    const potentialTop3Clicks = round(impressions * expectedCtrForPosition(3), 1);

    quickWins.push({
      [dimension]: row.keys?.[0] ?? "",
      clicks: round(clicks, 2),
      impressions: Math.round(impressions),
      ctrPercent: round(ctr * 100, 2),
      position: round(position, 2),
      opportunityScore,
      potentialTop3Clicks,
      estimatedUpsideClicks: round(Math.max(0, potentialTop3Clicks - clicks), 1),
    });
  }

  quickWins.sort((a, b) => b.opportunityScore - a.opportunityScore);

  return {
    siteUrl,
    dateRange: { startDate: start, endDate: end },
    dimension,
    positionRange: { minPosition, maxPosition },
    totalCandidates: quickWins.length,
    quickWins: quickWins.slice(0, limit),
  };
}

/**
 * 5. Detect keyword cannibalization where multiple URLs compete for the same query.
 */
export async function findCannibalization(
  client,
  {
    siteUrl,
    startDate,
    endDate,
    minImpressions = 50,
    minSecondaryShare = 0.1,
    searchType = "web",
    rowLimit = 5000,
    limit = 25,
    today,
  }
) {
  const defaults = getDefaultDateRange(28, 3, today);
  const start = startDate || defaults.startDate;
  const end = endDate || defaults.endDate;

  const res = await client.searchAnalytics(siteUrl, {
    startDate: start,
    endDate: end,
    dimensions: ["query", "page"],
    type: searchType,
    rowLimit,
  });

  const rows = Array.isArray(res?.rows) ? res.rows : [];
  const byQuery = new Map();

  for (const row of rows) {
    const query = row.keys?.[0] ?? "";
    const page = row.keys?.[1] ?? "";
    if (!query || !page) continue;
    const list = byQuery.get(query) ?? [];
    list.push({
      page,
      clicks: round(Number(row.clicks ?? 0), 2),
      impressions: Math.round(Number(row.impressions ?? 0)),
      ctrPercent: round(Number(row.ctr ?? 0) * 100, 2),
      position: round(Number(row.position ?? 0), 2),
    });
    byQuery.set(query, list);
  }

  const findings = [];
  for (const [query, pages] of byQuery.entries()) {
    if (pages.length < 2) continue;
    const totalImpressions = pages.reduce((sum, p) => sum + p.impressions, 0);
    const totalClicks = pages.reduce((sum, p) => sum + p.clicks, 0);
    if (totalImpressions < minImpressions) continue;

    const sortedPages = [...pages].sort((a, b) => b.impressions - a.impressions);
    const secondaryImpressions = totalImpressions - sortedPages[0].impressions;
    const secondaryShare = totalImpressions > 0 ? secondaryImpressions / totalImpressions : 0;
    if (secondaryShare < minSecondaryShare) continue;

    findings.push({
      query,
      totalClicks: round(totalClicks, 2),
      totalImpressions,
      competingPageCount: sortedPages.length,
      secondaryImpressionSharePercent: round(secondaryShare * 100, 2),
      pages: sortedPages.map((p) => ({
        ...p,
        impressionSharePercent: round((p.impressions / totalImpressions) * 100, 2),
      })),
    });
  }

  findings.sort((a, b) => b.totalImpressions - a.totalImpressions);

  return {
    siteUrl,
    dateRange: { startDate: start, endDate: end },
    totalFlaggedQueries: findings.length,
    cannibalization: findings.slice(0, limit),
  };
}

/**
 * 6. Detect decaying pages comparing a recent window against an earlier baseline window.
 */
export async function detectContentDecay(
  client,
  {
    siteUrl,
    recentDays = 28,
    baselineDaysAgo = 90,
    minBaselineClicks = 20,
    minDropPercent = 20,
    searchType = "web",
    rowLimit = 2000,
    limit = 25,
    today,
  }
) {
  const recent = getDefaultDateRange(recentDays, 3, today);
  const baselineEnd = shiftDate(recent.endDate, -baselineDaysAgo);
  const baselineStart = shiftDate(baselineEnd, -(recentDays - 1));

  const [recentRes, baselineRes] = await Promise.all([
    client.searchAnalytics(siteUrl, {
      startDate: recent.startDate,
      endDate: recent.endDate,
      dimensions: ["page"],
      type: searchType,
      rowLimit,
    }),
    client.searchAnalytics(siteUrl, {
      startDate: baselineStart,
      endDate: baselineEnd,
      dimensions: ["page"],
      type: searchType,
      rowLimit,
    }),
  ]);

  const recentMap = new Map();
  for (const row of recentRes?.rows ?? []) {
    recentMap.set(row.keys?.[0] ?? "", row);
  }

  const decayingPages = [];
  for (const baseRow of baselineRes?.rows ?? []) {
    const page = baseRow.keys?.[0] ?? "";
    const baseClicks = Number(baseRow.clicks ?? 0);
    if (baseClicks < minBaselineClicks) continue;

    const recRow = recentMap.get(page);
    const recClicks = Number(recRow?.clicks ?? 0);
    const clicksLost = baseClicks - recClicks;
    const dropPercent = (clicksLost / baseClicks) * 100;

    if (dropPercent < minDropPercent) continue;

    const baseImp = Number(baseRow.impressions ?? 0);
    const recImp = Number(recRow?.impressions ?? 0);
    const basePos = Number(baseRow.position ?? 0);
    const recPos = Number(recRow?.position ?? 0);

    decayingPages.push({
      page,
      baselineClicks: round(baseClicks, 2),
      recentClicks: round(recClicks, 2),
      clicksLost: round(clicksLost, 2),
      dropPercent: round(dropPercent, 2),
      baselineImpressions: Math.round(baseImp),
      recentImpressions: Math.round(recImp),
      baselinePosition: round(basePos, 2),
      recentPosition: round(recPos, 2),
      positionDelta: recRow ? round(recPos - basePos, 2) : null,
    });
  }

  decayingPages.sort((a, b) => b.clicksLost - a.clicksLost);

  return {
    siteUrl,
    recentPeriod: recent,
    baselinePeriod: { startDate: baselineStart, endDate: baselineEnd },
    totalDecayingPages: decayingPages.length,
    decayingPages: decayingPages.slice(0, limit),
  };
}

/**
 * 7. Detect sudden organic traffic drops and daily anomalies.
 */
export async function detectTrafficDrops(
  client,
  {
    siteUrl,
    lookbackDays = 56,
    dropThresholdPercent = 20,
    includeBreakdown = true,
    searchType = "web",
    today,
  }
) {
  const { startDate, endDate } = getDefaultDateRange(lookbackDays, 3, today);

  const dailyRes = await client.searchAnalytics(siteUrl, {
    startDate,
    endDate,
    dimensions: ["date"],
    type: searchType,
    rowLimit: 500,
  });

  const daily = (dailyRes?.rows ?? [])
    .map((row) => formatRow(row, ["date"]))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  if (daily.length < 14) {
    return {
      siteUrl,
      dateRange: { startDate, endDate },
      dropDetected: false,
      message: "Insufficient daily data (fewer than 14 days) to evaluate traffic drops.",
      daysAnalyzed: daily.length,
      anomalies: [],
    };
  }

  const recent7 = daily.slice(-7);
  const baseline = daily.slice(0, -7);

  const recentAvgClicks =
    recent7.reduce((sum, d) => sum + d.clicks, 0) / recent7.length;
  const baselineAvgClicks =
    baseline.reduce((sum, d) => sum + d.clicks, 0) / baseline.length;

  const recentAvgImpressions =
    recent7.reduce((sum, d) => sum + d.impressions, 0) / recent7.length;
  const baselineAvgImpressions =
    baseline.reduce((sum, d) => sum + d.impressions, 0) / baseline.length;

  const clicksChangePercent = pctChange(recentAvgClicks, baselineAvgClicks);
  const impressionsChangePercent = pctChange(
    recentAvgImpressions,
    baselineAvgImpressions
  );

  // Rolling anomaly detection using preceding 7-day baseline stats
  const anomalies = [];
  for (let i = 7; i < daily.length; i += 1) {
    const window = daily.slice(i - 7, i);
    const mean = window.reduce((s, d) => s + d.clicks, 0) / window.length;
    const variance =
      window.reduce((s, d) => s + (d.clicks - mean) ** 2, 0) / window.length;
    const std = Math.sqrt(variance);
    const current = daily[i];
    if (mean <= 0) continue;

    const dropPct = ((mean - current.clicks) / mean) * 100;
    const zScore = std > 0 ? (current.clicks - mean) / std : 0;

    if (dropPct >= dropThresholdPercent && (zScore <= -2 || std === 0)) {
      anomalies.push({
        date: current.date,
        clicks: current.clicks,
        rolling7dMeanClicks: round(mean, 2),
        dropPercent: round(dropPct, 2),
        zScore: round(zScore, 2),
      });
    }
  }

  const dropDetected =
    (clicksChangePercent !== null && clicksChangePercent <= -dropThresholdPercent) ||
    anomalies.some((a) => a.date >= recent7[0].date);

  const result = {
    siteUrl,
    dateRange: { startDate, endDate },
    daysAnalyzed: daily.length,
    dropDetected,
    severity:
      clicksChangePercent !== null && clicksChangePercent <= -40
        ? "high"
        : dropDetected
          ? "medium"
          : "none",
    recent7dWindow: {
      startDate: recent7[0].date,
      endDate: recent7[recent7.length - 1].date,
      avgDailyClicks: round(recentAvgClicks, 2),
      avgDailyImpressions: round(recentAvgImpressions, 2),
    },
    baselineWindow: {
      startDate: baseline[0].date,
      endDate: baseline[baseline.length - 1].date,
      avgDailyClicks: round(baselineAvgClicks, 2),
      avgDailyImpressions: round(baselineAvgImpressions, 2),
    },
    clicksChangePercent,
    impressionsChangePercent,
    anomalies,
  };

  if (includeBreakdown && dropDetected) {
    const prevEnd = shiftDate(recent7[0].date, -1);
    const prevStart = shiftDate(prevEnd, -6);
    const [pageCmp, queryCmp] = await Promise.all([
      comparePeriods(client, {
        siteUrl,
        currentStartDate: recent7[0].date,
        currentEndDate: recent7[recent7.length - 1].date,
        previousStartDate: prevStart,
        previousEndDate: prevEnd,
        dimension: "page",
        searchType,
        rowLimit: 500,
        limit: 10,
      }),
      comparePeriods(client, {
        siteUrl,
        currentStartDate: recent7[0].date,
        currentEndDate: recent7[recent7.length - 1].date,
        previousStartDate: prevStart,
        previousEndDate: prevEnd,
        dimension: "query",
        searchType,
        rowLimit: 500,
        limit: 10,
      }),
    ]);
    result.topDecliningPages = pageCmp.topLosers;
    result.topDecliningQueries = queryCmp.topLosers;
  }

  return result;
}

/**
 * 8. Split query performance into branded vs non-branded buckets.
 */
export async function brandSplit(
  client,
  {
    siteUrl,
    brandTerms,
    startDate,
    endDate,
    searchType = "web",
    rowLimit = 5000,
    topLimit = 15,
    today,
  }
) {
  if (!Array.isArray(brandTerms) || brandTerms.length === 0) {
    throw new GscApiError(
      'Parameter "brandTerms" must be a non-empty array of brand names or regex patterns.',
      { code: "INVALID_INPUT" }
    );
  }

  const matchers = brandTerms.map((term) => {
    const raw = String(term).trim();
    if (raw.startsWith("/") && raw.lastIndexOf("/") > 0) {
      const lastSlash = raw.lastIndexOf("/");
      const pattern = raw.slice(1, lastSlash);
      const flags = raw.slice(lastSlash + 1) || "i";
      try {
        return new RegExp(pattern, flags);
      } catch (err) {
        throw new GscApiError(`Invalid regex in brandTerms "${raw}": ${err.message}`, {
          code: "INVALID_INPUT",
        });
      }
    }
    const escaped = raw.toLowerCase();
    return { test: (query) => query.toLowerCase().includes(escaped) };
  });

  const defaults = getDefaultDateRange(28, 3, today);
  const start = startDate || defaults.startDate;
  const end = endDate || defaults.endDate;

  const res = await client.searchAnalytics(siteUrl, {
    startDate: start,
    endDate: end,
    dimensions: ["query"],
    type: searchType,
    rowLimit,
  });

  const rows = Array.isArray(res?.rows) ? res.rows : [];
  const brandedRows = [];
  const nonBrandedRows = [];

  for (const row of rows) {
    const query = String(row.keys?.[0] ?? "");
    const isBranded = matchers.some((m) => m.test(query));
    if (isBranded) brandedRows.push(row);
    else nonBrandedRows.push(row);
  }

  const brandedSummary = summarizeRows(brandedRows);
  const nonBrandedSummary = summarizeRows(nonBrandedRows);
  const totalClicks = brandedSummary.totalClicks + nonBrandedSummary.totalClicks;
  const totalImpressions =
    brandedSummary.totalImpressions + nonBrandedSummary.totalImpressions;

  const topSort = (a, b) => Number(b.clicks ?? 0) - Number(a.clicks ?? 0);

  return {
    siteUrl,
    dateRange: { startDate: start, endDate: end },
    brandTerms,
    branded: {
      ...brandedSummary,
      clickSharePercent:
        totalClicks > 0 ? round((brandedSummary.totalClicks / totalClicks) * 100, 2) : 0,
      impressionSharePercent:
        totalImpressions > 0
          ? round((brandedSummary.totalImpressions / totalImpressions) * 100, 2)
          : 0,
      topQueries: [...brandedRows]
        .sort(topSort)
        .slice(0, topLimit)
        .map((r) => formatRow(r, ["query"])),
    },
    nonBranded: {
      ...nonBrandedSummary,
      clickSharePercent:
        totalClicks > 0
          ? round((nonBrandedSummary.totalClicks / totalClicks) * 100, 2)
          : 0,
      impressionSharePercent:
        totalImpressions > 0
          ? round((nonBrandedSummary.totalImpressions / totalImpressions) * 100, 2)
          : 0,
      topQueries: [...nonBrandedRows]
        .sort(topSort)
        .slice(0, topLimit)
        .map((r) => formatRow(r, ["query"])),
    },
  };
}

/**
 * 9. Run a comprehensive site SEO health diagnosis in parallel with partial-failure resilience.
 */
export async function diagnoseSite(
  client,
  { siteUrl, days = 28, searchType = "web", today }
) {
  const [siteSettled, sitemapsSettled, perfSettled, ctrSettled, quickWinsSettled, decaySettled] =
    await Promise.allSettled([
      client.getSite(siteUrl),
      client.listSitemaps(siteUrl),
      comparePeriods(client, { siteUrl, days, searchType, today }),
      findCtrOpportunities(client, { siteUrl, limit: 10, searchType, today }),
      detectQuickWins(client, { siteUrl, limit: 10, searchType, today }),
      detectContentDecay(client, { siteUrl, limit: 10, searchType, today }),
    ]);

  const issues = [];
  const recommendations = [];
  const errors = {};

  const site = siteSettled.status === "fulfilled" ? siteSettled.value : null;
  if (siteSettled.status === "rejected") {
    errors.site = siteSettled.reason?.message ?? String(siteSettled.reason);
  }

  let sitemapSummary = null;
  if (sitemapsSettled.status === "fulfilled") {
    const sitemaps = sitemapsSettled.value?.sitemap ?? [];
    const totalErrors = sitemaps.reduce((s, sm) => s + Number(sm.errors ?? 0), 0);
    const totalWarnings = sitemaps.reduce((s, sm) => s + Number(sm.warnings ?? 0), 0);
    const pendingCount = sitemaps.filter((sm) => sm.isPending).length;
    sitemapSummary = {
      count: sitemaps.length,
      totalErrors,
      totalWarnings,
      pendingCount,
    };
    if (sitemaps.length === 0) {
      issues.push({
        severity: "high",
        area: "sitemaps",
        message: "No sitemaps submitted for this property.",
      });
      recommendations.push("Submit your XML sitemap using submit_sitemap.");
    } else if (totalErrors > 0) {
      issues.push({
        severity: "high",
        area: "sitemaps",
        message: `Submitted sitemaps report ${totalErrors} error(s).`,
      });
      recommendations.push("Inspect affected sitemaps with get_sitemap and fix reported errors.");
    }
    if (totalWarnings > 0) {
      issues.push({
        severity: "low",
        area: "sitemaps",
        message: `Submitted sitemaps report ${totalWarnings} warning(s).`,
      });
    }
  } else {
    errors.sitemaps = sitemapsSettled.reason?.message ?? String(sitemapsSettled.reason);
  }

  let performance = null;
  if (perfSettled.status === "fulfilled") {
    performance = perfSettled.value;
    const change = performance.deltas.clicksChangePercent;
    if (change !== null && change <= -20) {
      issues.push({
        severity: change <= -40 ? "high" : "medium",
        area: "traffic",
        message: `Clicks declined ${change}% vs previous ${days}-day period.`,
      });
      recommendations.push(
        "Run detect_traffic_drops and compare_periods by page/query to isolate the decline."
      );
    }
  } else {
    errors.performance = perfSettled.reason?.message ?? String(perfSettled.reason);
  }

  let ctrOpportunities = null;
  if (ctrSettled.status === "fulfilled") {
    ctrOpportunities = ctrSettled.value;
    if (ctrOpportunities.totalCandidates > 0) {
      issues.push({
        severity: "medium",
        area: "ctr",
        message: `${ctrOpportunities.totalCandidates} query/queries have below-benchmark CTR.`,
      });
      recommendations.push(
        "Improve title tags and meta descriptions on top opportunities from find_ctr_opportunities."
      );
    }
  } else {
    errors.ctrOpportunities = ctrSettled.reason?.message ?? String(ctrSettled.reason);
  }

  let quickWins = null;
  if (quickWinsSettled.status === "fulfilled") {
    quickWins = quickWinsSettled.value;
    if (quickWins.totalCandidates > 0) {
      recommendations.push(
        `Prioritize ${Math.min(5, quickWins.totalCandidates)} striking-distance queries (positions 4–20) with refreshed content and internal links.`
      );
    }
  } else {
    errors.quickWins = quickWinsSettled.reason?.message ?? String(quickWinsSettled.reason);
  }

  let contentDecay = null;
  if (decaySettled.status === "fulfilled") {
    contentDecay = decaySettled.value;
    if (contentDecay.totalDecayingPages > 0) {
      issues.push({
        severity: contentDecay.totalDecayingPages >= 5 ? "medium" : "low",
        area: "content_decay",
        message: `${contentDecay.totalDecayingPages} page(s) show significant click decay compared to the prior baseline.`,
      });
      recommendations.push(
        "Refresh or consolidate the highest-loss URLs identified in detect_content_decay."
      );
    }
  } else {
    errors.contentDecay = decaySettled.reason?.message ?? String(decaySettled.reason);
  }

  const severityRank = { high: 0, medium: 1, low: 2 };
  issues.sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9));

  return {
    siteUrl,
    permissionLevel: site?.permissionLevel ?? null,
    sitemapSummary,
    performance,
    topCtrOpportunities: ctrOpportunities?.opportunities ?? [],
    topQuickWins: quickWins?.quickWins ?? [],
    topDecayingPages: contentDecay?.decayingPages ?? [],
    issues,
    recommendations,
    ...(Object.keys(errors).length > 0 ? { partialErrors: errors } : {}),
  };
}

/**
 * 10. Portfolio overview across all verified (or selected) Search Console properties.
 */
export async function multiSiteOverview(
  client,
  { siteUrls, days = 28, searchType = "web", concurrency = 4, today }
) {
  let targets = Array.isArray(siteUrls) && siteUrls.length > 0 ? siteUrls : null;
  if (!targets) {
    const sitesRes = await client.listSites();
    targets = (sitesRes?.siteEntry ?? [])
      .map((entry) => entry.siteUrl)
      .filter((u) => typeof u === "string" && u.length > 0);
  }

  const safeConcurrency = Math.max(1, Math.min(8, Math.floor(concurrency || 4)));
  const siteResults = await mapWithConcurrency(targets, safeConcurrency, async (siteUrl) => {
    try {
      const cmp = await comparePeriods(client, { siteUrl, days, searchType, today });
      return {
        siteUrl,
        ok: true,
        currentClicks: cmp.currentPeriod.totalClicks,
        previousClicks: cmp.previousPeriod.totalClicks,
        clicksDelta: cmp.deltas.clicksDelta,
        clicksChangePercent: cmp.deltas.clicksChangePercent,
        currentImpressions: cmp.currentPeriod.totalImpressions,
        avgCtrPercent: cmp.currentPeriod.avgCtrPercent,
        avgPosition: cmp.currentPeriod.avgPosition,
      };
    } catch (err) {
      return {
        siteUrl,
        ok: false,
        currentClicks: 0,
        previousClicks: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  siteResults.sort((a, b) => (b.currentClicks ?? 0) - (a.currentClicks ?? 0));

  const totals = siteResults.reduce(
    (acc, s) => {
      if (s.ok) {
        acc.totalClicks += s.currentClicks;
        acc.totalPreviousClicks += s.previousClicks;
        acc.totalImpressions += s.currentImpressions;
        acc.succeededSites += 1;
      } else {
        acc.failedSites += 1;
      }
      return acc;
    },
    {
      totalClicks: 0,
      totalPreviousClicks: 0,
      totalImpressions: 0,
      succeededSites: 0,
      failedSites: 0,
    }
  );

  return {
    days,
    searchType,
    totalSites: siteResults.length,
    succeededSites: totals.succeededSites,
    failedSites: totals.failedSites,
    portfolioClicks: round(totals.totalClicks, 2),
    portfolioPreviousClicks: round(totals.totalPreviousClicks, 2),
    portfolioClicksChangePercent: pctChange(
      totals.totalClicks,
      totals.totalPreviousClicks
    ),
    portfolioImpressions: totals.totalImpressions,
    sites: siteResults,
  };
}
