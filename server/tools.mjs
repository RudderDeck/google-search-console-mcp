import {
  batchInspectUrls,
  brandSplit,
  comparePeriods,
  detectContentDecay,
  detectQuickWins,
  detectTrafficDrops,
  diagnoseSite,
  findCannibalization,
  findCtrOpportunities,
  formatRow,
  getDefaultDateRange,
  multiSiteOverview,
} from "./analytics.mjs";
import { GscApiError } from "./auth.mjs";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SC_DOMAIN_RE = /^sc-domain:[a-z0-9.-]+\.[a-z]{2,}$/i;

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const WRITE_IDEMPOTENT = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
});

const SEARCH_TYPES = ["web", "image", "video", "news", "discover", "googleNews"];
const DIMENSIONS = ["date", "query", "page", "country", "device", "searchAppearance"];
const ANALYSIS_DIMENSIONS = ["query", "page", "country", "device", "date", "searchAppearance"];
const DEVICES = ["DESKTOP", "MOBILE", "TABLET"];

function validationError(message) {
  return new GscApiError(message, { code: "INVALID_INPUT" });
}

function assertObject(args) {
  if (args === undefined || args === null) {
    return {};
  }
  if (typeof args !== "object" || Array.isArray(args)) {
    throw validationError("Tool arguments must be an object.");
  }
  return args;
}

function requireString(args, field) {
  const value = args[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw validationError(`Parameter "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(args, field, defaultValue) {
  const value = args[field];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== "string") {
    throw validationError(`Parameter "${field}" must be a string.`);
  }
  return value.trim();
}

/**
 * Validate a Google Search Console property identifier:
 * accepts both URL-prefix properties (http:// or https://) and Domain properties (sc-domain:example.com).
 */
export function validateSiteUrl(value, field = "siteUrl") {
  if (typeof value !== "string" || value.trim() === "") {
    throw validationError(`Parameter "${field}" must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith("sc-domain:")) {
    if (!SC_DOMAIN_RE.test(trimmed)) {
      throw validationError(
        `Parameter "${field}" is not a valid domain property. Expected format: sc-domain:example.com.`
      );
    }
    return trimmed;
  }
  return validateHttpUrl(trimmed, field);
}

function validateHttpUrl(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    throw validationError(`Parameter "${field}" must be a non-empty URL.`);
  }
  const trimmed = value.trim();
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw validationError(`Parameter "${field}" must be a valid http:// or https:// URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw validationError(`Parameter "${field}" must use http:// or https:// protocol.`);
  }
  return trimmed;
}

function requireSiteUrl(args, field = "siteUrl") {
  return validateSiteUrl(args[field], field);
}

function requireHttpUrl(args, field) {
  return validateHttpUrl(args[field], field);
}

function optionalIsoDate(args, field) {
  const value = args[field];
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) {
    throw validationError(`Parameter "${field}" must be in YYYY-MM-DD format.`);
  }
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    throw validationError(`Parameter "${field}" is not a valid calendar date: ${value}.`);
  }
  return value;
}

function optionalEnum(args, field, allowed, defaultValue) {
  const value = args[field];
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw validationError(
      `Parameter "${field}" must be one of: ${allowed.join(", ")}.`
    );
  }
  return value;
}

function optionalIntRange(args, field, min, max, defaultValue) {
  const value = args[field];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw validationError(
      `Parameter "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

function optionalNumberRange(args, field, min, max, defaultValue) {
  const value = args[field];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw validationError(
      `Parameter "${field}" must be a number between ${min} and ${max}.`
    );
  }
  return value;
}

function optionalBoolean(args, field, defaultValue) {
  const value = args[field];
  if (value === undefined || value === null) {
    return defaultValue;
  }
  if (typeof value !== "boolean") {
    throw validationError(`Parameter "${field}" must be a boolean.`);
  }
  return value;
}

function optionalStringArray(args, field) {
  const value = args[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw validationError(`Parameter "${field}" must be an array of strings.`);
  }
  return value;
}

function buildSearchAnalyticsFilters(args) {
  const groups = Array.isArray(args.dimensionFilterGroups)
    ? structuredClone(args.dimensionFilterGroups)
    : [];

  const shorthand = [];
  if (args.queryFilter !== undefined && args.queryFilter !== null && args.queryFilter !== "") {
    shorthand.push({
      dimension: "query",
      operator: optionalEnum(
        args,
        "queryOperator",
        ["contains", "equals", "notContains", "notEquals", "includingRegex", "excludingRegex"],
        "contains"
      ),
      expression: requireString(args, "queryFilter"),
    });
  }
  if (args.pageFilter !== undefined && args.pageFilter !== null && args.pageFilter !== "") {
    shorthand.push({
      dimension: "page",
      operator: optionalEnum(
        args,
        "pageOperator",
        ["contains", "equals", "notContains", "notEquals", "includingRegex", "excludingRegex"],
        "contains"
      ),
      expression: requireString(args, "pageFilter"),
    });
  }
  if (args.countryFilter !== undefined && args.countryFilter !== null && args.countryFilter !== "") {
    shorthand.push({
      dimension: "country",
      operator: "equals",
      expression: requireString(args, "countryFilter").toLowerCase(),
    });
  }
  if (args.deviceFilter !== undefined && args.deviceFilter !== null && args.deviceFilter !== "") {
    shorthand.push({
      dimension: "device",
      operator: "equals",
      expression: optionalEnum(args, "deviceFilter", DEVICES),
    });
  }

  if (shorthand.length > 0) {
    groups.push({
      groupType: "and",
      filters: shorthand,
    });
  }

  return groups.length > 0 ? groups : undefined;
}

const TOOL_DEFINITIONS = [
  // --- 1. Sites (4) ---
  {
    name: "list_sites",
    description:
      "List all Google Search Console properties accessible to the authenticated account, including exact siteUrl values (e.g., sc-domain:example.com or https://www.example.com/) and permission levels.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    async handler(_args, client) {
      return client.listSites();
    },
  },
  {
    name: "get_site",
    description:
      "Retrieve permission level and metadata for a single Google Search Console property.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: {
          type: "string",
          description:
            'Exact property URL from list_sites (e.g., "sc-domain:example.com" or "https://www.example.com/").',
        },
      },
    },
    async handler(args, client) {
      return client.getSite(requireSiteUrl(args));
    },
  },
  {
    name: "add_site",
    description:
      "Add a URL-prefix property to the authenticated Google Search Console account. Note: Google's API only supports adding URL-prefix properties (e.g., https://www.example.com/) programmatically; Domain properties must be added in the Search Console UI.",
    annotations: WRITE_IDEMPOTENT,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: {
          type: "string",
          description: 'URL-prefix property to add (e.g., "https://www.example.com/").',
        },
      },
    },
    async handler(args, client) {
      return client.addSite(requireHttpUrl(args, "siteUrl"));
    },
  },
  {
    name: "delete_site",
    description:
      "DESTRUCTIVE: Remove a property from the authenticated Google Search Console account. Always obtain explicit user confirmation before calling.",
    annotations: DESTRUCTIVE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: {
          type: "string",
          description: "Exact property URL to remove.",
        },
      },
    },
    async handler(args, client) {
      return client.deleteSite(requireSiteUrl(args));
    },
  },

  // --- 2. Sitemaps (4) ---
  {
    name: "list_sitemaps",
    description:
      "List all sitemaps submitted for a Google Search Console property, including error/warning counts, pending status, and last download timestamps.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        sitemapIndex: {
          type: "string",
          description: "Optional sitemap index URL to list only child sitemaps under it.",
        },
      },
    },
    async handler(args, client) {
      const siteUrl = requireSiteUrl(args);
      const sitemapIndex =
        args.sitemapIndex !== undefined && args.sitemapIndex !== null && args.sitemapIndex !== ""
          ? requireHttpUrl(args, "sitemapIndex")
          : undefined;
      return client.listSitemaps(siteUrl, { sitemapIndex });
    },
  },
  {
    name: "get_sitemap",
    description:
      "Retrieve detailed status, submitted/indexed content counts, errors, and warnings for a specific sitemap.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "feedpath"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        feedpath: {
          type: "string",
          description: 'Full URL of the sitemap (e.g., "https://www.example.com/sitemap.xml").',
        },
      },
    },
    async handler(args, client) {
      return client.getSitemap(requireSiteUrl(args), requireHttpUrl(args, "feedpath"));
    },
  },
  {
    name: "submit_sitemap",
    description:
      "Submit or re-submit an XML sitemap (or RSS/Atom feed) to Google Search Console for processing.",
    annotations: WRITE_IDEMPOTENT,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "feedpath"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        feedpath: {
          type: "string",
          description: 'Full URL of the sitemap to submit (e.g., "https://www.example.com/sitemap.xml").',
        },
      },
    },
    async handler(args, client) {
      return client.submitSitemap(requireSiteUrl(args), requireHttpUrl(args, "feedpath"));
    },
  },
  {
    name: "delete_sitemap",
    description:
      "DESTRUCTIVE: Remove a submitted sitemap from Google Search Console. Always obtain explicit user confirmation before calling.",
    annotations: DESTRUCTIVE,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "feedpath"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        feedpath: { type: "string", description: "Full URL of the sitemap to delete." },
      },
    },
    async handler(args, client) {
      return client.deleteSitemap(requireSiteUrl(args), requireHttpUrl(args, "feedpath"));
    },
  },

  // --- 3. Search Analytics (1) ---
  {
    name: "search_analytics",
    description:
      "Query Google Search Console Search Analytics (clicks, impressions, CTR, average position) with dimensions, date ranges (defaults to last 28 days ending 3 days ago), shorthand filters, or raw dimensionFilterGroups.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        startDate: { type: "string", description: "Start date (YYYY-MM-DD)." },
        endDate: { type: "string", description: "End date (YYYY-MM-DD)." },
        dimensions: {
          type: "array",
          items: { type: "string", enum: DIMENSIONS },
          description: 'Dimensions to group by (e.g., ["query"], ["page"], ["query", "page"]).',
        },
        searchType: {
          type: "string",
          enum: SEARCH_TYPES,
          description: 'Search type filter (default: "web").',
        },
        rowLimit: {
          type: "integer",
          minimum: 1,
          maximum: 25000,
          description: "Maximum rows to return (1–25000, default: 100).",
        },
        startRow: {
          type: "integer",
          minimum: 0,
          description: "Zero-based pagination offset (default: 0).",
        },
        dataState: {
          type: "string",
          enum: ["all", "final"],
          description: 'Include fresh unfinalized data ("all") or finalized only ("final").',
        },
        queryFilter: { type: "string", description: "Shorthand filter expression for query dimension." },
        queryOperator: {
          type: "string",
          enum: ["contains", "equals", "notContains", "notEquals", "includingRegex", "excludingRegex"],
          description: 'Operator for queryFilter (default: "contains").',
        },
        pageFilter: { type: "string", description: "Shorthand filter expression for page dimension." },
        pageOperator: {
          type: "string",
          enum: ["contains", "equals", "notContains", "notEquals", "includingRegex", "excludingRegex"],
          description: 'Operator for pageFilter (default: "contains").',
        },
        countryFilter: {
          type: "string",
          description: 'Shorthand ISO 3166-1 alpha-3 country code (e.g., "usa", "jpn", "gbr").',
        },
        deviceFilter: {
          type: "string",
          enum: DEVICES,
          description: "Shorthand device category filter.",
        },
        dimensionFilterGroups: {
          type: "array",
          items: { type: "object" },
          description: "Raw Google Search Console dimensionFilterGroups array for advanced filtering.",
        },
      },
    },
    async handler(args, client) {
      const siteUrl = requireSiteUrl(args);
      const defaults = getDefaultDateRange(28, 3);
      const startDate = optionalIsoDate(args, "startDate") || defaults.startDate;
      const endDate = optionalIsoDate(args, "endDate") || defaults.endDate;
      if (startDate > endDate) {
        throw validationError('"startDate" must be on or before "endDate".');
      }

      const dimensions = optionalStringArray(args, "dimensions") ?? [];
      for (const dim of dimensions) {
        if (!DIMENSIONS.includes(dim)) {
          throw validationError(
            `Invalid dimension "${dim}". Allowed values: ${DIMENSIONS.join(", ")}.`
          );
        }
      }

      const body = {
        startDate,
        endDate,
        type: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        rowLimit: optionalIntRange(args, "rowLimit", 1, 25000, 100),
        startRow: optionalIntRange(args, "startRow", 0, 1000000, 0),
      };
      if (dimensions.length > 0) body.dimensions = dimensions;

      const dataState = optionalEnum(args, "dataState", ["all", "final"]);
      if (dataState) body.dataState = dataState;

      const filterGroups = buildSearchAnalyticsFilters(args);
      if (filterGroups) body.dimensionFilterGroups = filterGroups;

      const raw = await client.searchAnalytics(siteUrl, body);
      const rows = (raw?.rows ?? []).map((row) => formatRow(row, dimensions));

      return {
        siteUrl,
        dateRange: { startDate, endDate },
        searchType: body.type,
        dimensions,
        rowCount: rows.length,
        responseAggregationType: raw?.responseAggregationType ?? null,
        rows,
      };
    },
  },

  // --- 4. URL Inspection (2) ---
  {
    name: "inspect_url",
    description:
      "Inspect a single URL's live Google index status, coverage state, canonical URLs, crawl time, mobile usability, and rich results verdict via the URL Inspection API.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "inspectionUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        inspectionUrl: {
          type: "string",
          description: "Full URL to inspect (must belong to siteUrl).",
        },
        languageCode: {
          type: "string",
          description: 'IETF language code for localized issue messages (default: "en-US").',
        },
      },
    },
    async handler(args, client) {
      return client.inspectUrl({
        siteUrl: requireSiteUrl(args),
        inspectionUrl: requireHttpUrl(args, "inspectionUrl"),
        languageCode: optionalString(args, "languageCode", "en-US") || "en-US",
      });
    },
  },
  {
    name: "batch_inspect_urls",
    description:
      "Inspect 1–50 URLs concurrently via the URL Inspection API with per-URL error isolation and aggregate verdict counts. Keep targeted to respect GSC's ~2,000 inspections/day per-property quota.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "urls"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        urls: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string" },
          description: "List of 1 to 50 full URLs belonging to siteUrl.",
        },
        languageCode: {
          type: "string",
          description: 'IETF language code (default: "en-US").',
        },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 5,
          description: "Concurrent inspection requests (1–5, default: 3).",
        },
      },
    },
    async handler(args, client) {
      const siteUrl = requireSiteUrl(args);
      const urls = optionalStringArray(args, "urls");
      if (!urls || urls.length === 0 || urls.length > 50) {
        throw validationError('Parameter "urls" must contain between 1 and 50 URLs.');
      }
      for (const u of urls) validateHttpUrl(u, "urls[]");
      return batchInspectUrls(client, {
        siteUrl,
        urls,
        languageCode: optionalString(args, "languageCode", "en-US") || "en-US",
        concurrency: optionalIntRange(args, "concurrency", 1, 5, 3),
      });
    },
  },

  // --- 5. SEO Diagnostics (9) ---
  {
    name: "compare_periods",
    description:
      "Compare search performance between two date periods (default: last 28 days vs preceding 28 days, ending 3 days ago). Optionally break down by query, page, country, or device to surface top gainers and losers.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        days: {
          type: "integer",
          minimum: 1,
          maximum: 180,
          description: "Window length in days when explicit dates are omitted (default: 28).",
        },
        currentStartDate: { type: "string", description: "Current period start date (YYYY-MM-DD)." },
        currentEndDate: { type: "string", description: "Current period end date (YYYY-MM-DD)." },
        previousStartDate: { type: "string", description: "Previous period start date (YYYY-MM-DD)." },
        previousEndDate: { type: "string", description: "Previous period end date (YYYY-MM-DD)." },
        dimension: {
          type: "string",
          enum: ANALYSIS_DIMENSIONS,
          description: "Optional dimension to break down top gainers and losers.",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        rowLimit: {
          type: "integer",
          minimum: 1,
          maximum: 25000,
          description: "Rows fetched per period when dimension is set (default: 1000).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max gainers/losers returned (default: 20).",
        },
      },
    },
    async handler(args, client) {
      return comparePeriods(client, {
        siteUrl: requireSiteUrl(args),
        days: optionalIntRange(args, "days", 1, 180, 28),
        currentStartDate: optionalIsoDate(args, "currentStartDate"),
        currentEndDate: optionalIsoDate(args, "currentEndDate"),
        previousStartDate: optionalIsoDate(args, "previousStartDate"),
        previousEndDate: optionalIsoDate(args, "previousEndDate"),
        dimension: optionalEnum(args, "dimension", ANALYSIS_DIMENSIONS),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        rowLimit: optionalIntRange(args, "rowLimit", 1, 25000, 1000),
        limit: optionalIntRange(args, "limit", 1, 100, 20),
      });
    },
  },
  {
    name: "find_ctr_opportunities",
    description:
      "Identify high-impression queries or pages ranking well but underperforming benchmark CTR for their position, ranked by estimated missed clicks.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        startDate: { type: "string", description: "Start date (YYYY-MM-DD)." },
        endDate: { type: "string", description: "End date (YYYY-MM-DD)." },
        dimension: {
          type: "string",
          enum: ["query", "page"],
          description: 'Dimension to evaluate (default: "query").',
        },
        minImpressions: {
          type: "integer",
          minimum: 1,
          maximum: 10000000,
          description: "Minimum impressions threshold (default: 100).",
        },
        maxPosition: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Maximum average position to include (default: 10).",
        },
        minCtrGapRatio: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Minimum relative gap below expected CTR (0–1, default: 0.25).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max opportunities returned (default: 25).",
        },
      },
    },
    async handler(args, client) {
      return findCtrOpportunities(client, {
        siteUrl: requireSiteUrl(args),
        startDate: optionalIsoDate(args, "startDate"),
        endDate: optionalIsoDate(args, "endDate"),
        dimension: optionalEnum(args, "dimension", ["query", "page"], "query"),
        minImpressions: optionalIntRange(args, "minImpressions", 1, 10000000, 100),
        maxPosition: optionalNumberRange(args, "maxPosition", 1, 100, 10),
        minCtrGapRatio: optionalNumberRange(args, "minCtrGapRatio", 0, 1, 0.25),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        limit: optionalIntRange(args, "limit", 1, 100, 25),
      });
    },
  },
  {
    name: "detect_quick_wins",
    description:
      "Find striking-distance SEO quick wins (default positions 4–20 with high impressions) scored by impression volume and proximity to the top 3.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        startDate: { type: "string", description: "Start date (YYYY-MM-DD)." },
        endDate: { type: "string", description: "End date (YYYY-MM-DD)." },
        dimension: {
          type: "string",
          enum: ["query", "page"],
          description: 'Dimension to evaluate (default: "query").',
        },
        minPosition: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Minimum average position (default: 4).",
        },
        maxPosition: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Maximum average position (default: 20).",
        },
        minImpressions: {
          type: "integer",
          minimum: 1,
          maximum: 10000000,
          description: "Minimum impressions threshold (default: 100).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max quick wins returned (default: 25).",
        },
      },
    },
    async handler(args, client) {
      const minPosition = optionalNumberRange(args, "minPosition", 1, 100, 4);
      const maxPosition = optionalNumberRange(args, "maxPosition", 1, 100, 20);
      if (minPosition > maxPosition) {
        throw validationError('"minPosition" must be less than or equal to "maxPosition".');
      }
      return detectQuickWins(client, {
        siteUrl: requireSiteUrl(args),
        startDate: optionalIsoDate(args, "startDate"),
        endDate: optionalIsoDate(args, "endDate"),
        dimension: optionalEnum(args, "dimension", ["query", "page"], "query"),
        minPosition,
        maxPosition,
        minImpressions: optionalIntRange(args, "minImpressions", 1, 10000000, 100),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        limit: optionalIntRange(args, "limit", 1, 100, 25),
      });
    },
  },
  {
    name: "find_cannibalization",
    description:
      "Detect keyword cannibalization where multiple URLs on the same property compete for the same search query.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        startDate: { type: "string", description: "Start date (YYYY-MM-DD)." },
        endDate: { type: "string", description: "End date (YYYY-MM-DD)." },
        minImpressions: {
          type: "integer",
          minimum: 1,
          maximum: 10000000,
          description: "Minimum combined query impressions (default: 50).",
        },
        minSecondaryShare: {
          type: "number",
          minimum: 0.01,
          maximum: 0.9,
          description: "Minimum share of impressions held by non-primary URL(s) (default: 0.10).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        rowLimit: {
          type: "integer",
          minimum: 100,
          maximum: 25000,
          description: "Max query+page rows to scan (default: 5000).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max cannibalized queries returned (default: 25).",
        },
      },
    },
    async handler(args, client) {
      return findCannibalization(client, {
        siteUrl: requireSiteUrl(args),
        startDate: optionalIsoDate(args, "startDate"),
        endDate: optionalIsoDate(args, "endDate"),
        minImpressions: optionalIntRange(args, "minImpressions", 1, 10000000, 50),
        minSecondaryShare: optionalNumberRange(args, "minSecondaryShare", 0.01, 0.9, 0.1),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        rowLimit: optionalIntRange(args, "rowLimit", 100, 25000, 5000),
        limit: optionalIntRange(args, "limit", 1, 100, 25),
      });
    },
  },
  {
    name: "detect_content_decay",
    description:
      "Find pages losing significant organic clicks compared to an earlier baseline window (default: recent 28 days vs 28 days ending 90 days earlier).",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        recentDays: {
          type: "integer",
          minimum: 7,
          maximum: 120,
          description: "Window size in days (default: 28).",
        },
        baselineDaysAgo: {
          type: "integer",
          minimum: 14,
          maximum: 365,
          description: "Days before recent end date where baseline ends (default: 90).",
        },
        minBaselineClicks: {
          type: "integer",
          minimum: 1,
          maximum: 1000000,
          description: "Minimum clicks in baseline window to qualify (default: 20).",
        },
        minDropPercent: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Minimum click drop percentage to flag (default: 20).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max decaying pages returned (default: 25).",
        },
      },
    },
    async handler(args, client) {
      return detectContentDecay(client, {
        siteUrl: requireSiteUrl(args),
        recentDays: optionalIntRange(args, "recentDays", 7, 120, 28),
        baselineDaysAgo: optionalIntRange(args, "baselineDaysAgo", 14, 365, 90),
        minBaselineClicks: optionalIntRange(args, "minBaselineClicks", 1, 1000000, 20),
        minDropPercent: optionalNumberRange(args, "minDropPercent", 1, 100, 20),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        limit: optionalIntRange(args, "limit", 1, 100, 25),
      });
    },
  },
  {
    name: "detect_traffic_drops",
    description:
      "Detect sudden organic traffic drops and daily anomalies using rolling 7-day baseline statistics. Automatically breaks down top declining pages and queries when a drop is found.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        lookbackDays: {
          type: "integer",
          minimum: 14,
          maximum: 365,
          description: "Daily history window in days (default: 56).",
        },
        dropThresholdPercent: {
          type: "number",
          minimum: 5,
          maximum: 95,
          description: "Percent drop threshold to flag (default: 20).",
        },
        includeBreakdown: {
          type: "boolean",
          description: "Fetch top declining pages and queries if a drop is detected (default: true).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
      },
    },
    async handler(args, client) {
      return detectTrafficDrops(client, {
        siteUrl: requireSiteUrl(args),
        lookbackDays: optionalIntRange(args, "lookbackDays", 14, 365, 56),
        dropThresholdPercent: optionalNumberRange(args, "dropThresholdPercent", 5, 95, 20),
        includeBreakdown: optionalBoolean(args, "includeBreakdown", true),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
      });
    },
  },
  {
    name: "brand_split",
    description:
      "Split search query clicks and impressions into branded vs non-branded segments using substring terms or /regex/flags patterns.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl", "brandTerms"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        brandTerms: {
          type: "array",
          minItems: 1,
          items: { type: "string" },
          description: 'Brand keywords (case-insensitive substring) or regex patterns like "/acme\\s+co/i".',
        },
        startDate: { type: "string", description: "Start date (YYYY-MM-DD)." },
        endDate: { type: "string", description: "End date (YYYY-MM-DD)." },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        rowLimit: {
          type: "integer",
          minimum: 100,
          maximum: 25000,
          description: "Max query rows to analyze (default: 5000).",
        },
        topLimit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max top queries returned per segment (default: 15).",
        },
      },
    },
    async handler(args, client) {
      const brandTerms = optionalStringArray(args, "brandTerms");
      if (!brandTerms || brandTerms.length === 0) {
        throw validationError('Parameter "brandTerms" must be a non-empty array of strings.');
      }
      return brandSplit(client, {
        siteUrl: requireSiteUrl(args),
        brandTerms,
        startDate: optionalIsoDate(args, "startDate"),
        endDate: optionalIsoDate(args, "endDate"),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        rowLimit: optionalIntRange(args, "rowLimit", 100, 25000, 5000),
        topLimit: optionalIntRange(args, "topLimit", 1, 100, 15),
      });
    },
  },
  {
    name: "diagnose_site",
    description:
      "Run a comprehensive SEO health check for a property in parallel: property access, sitemap errors, period-over-period performance, CTR opportunities, quick wins, and content decay, returning prioritized issues and recommendations.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["siteUrl"],
      properties: {
        siteUrl: { type: "string", description: "Exact property URL from list_sites." },
        days: {
          type: "integer",
          minimum: 7,
          maximum: 180,
          description: "Comparison window in days (default: 28).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
      },
    },
    async handler(args, client) {
      return diagnoseSite(client, {
        siteUrl: requireSiteUrl(args),
        days: optionalIntRange(args, "days", 7, 180, 28),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
      });
    },
  },
  {
    name: "multi_site_overview",
    description:
      "Compare search performance across all verified Google Search Console properties (or a selected subset) with portfolio totals and period-over-period changes.",
    annotations: READ_ONLY,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        siteUrls: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of property URLs. Omit to include all accessible sites.",
        },
        days: {
          type: "integer",
          minimum: 7,
          maximum: 180,
          description: "Comparison window in days (default: 28).",
        },
        searchType: { type: "string", enum: SEARCH_TYPES, description: 'Default: "web".' },
        concurrency: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description: "Concurrent site fetches (1–8, default: 4).",
        },
      },
    },
    async handler(args, client) {
      const siteUrls = optionalStringArray(args, "siteUrls");
      if (siteUrls) {
        for (const u of siteUrls) validateSiteUrl(u, "siteUrls[]");
      }
      return multiSiteOverview(client, {
        siteUrls,
        days: optionalIntRange(args, "days", 7, 180, 28),
        searchType: optionalEnum(args, "searchType", SEARCH_TYPES, "web"),
        concurrency: optionalIntRange(args, "concurrency", 1, 8, 4),
      });
    },
  },
];

const TOOL_MAP = new Map(TOOL_DEFINITIONS.map((tool) => [tool.name, tool]));

/**
 * Return the MCP `tools/list` payload array (without handler functions).
 */
export function getToolList() {
  return TOOL_DEFINITIONS.map(({ handler: _handler, ...schema }) => schema);
}

/**
 * Validate and dispatch an MCP `tools/call` invocation.
 *
 * @param {string} name
 * @param {Record<string, unknown>} rawArgs
 * @param {import("./client.mjs").GscClient} client
 */
export async function callTool(name, rawArgs, client) {
  const tool = TOOL_MAP.get(name);
  if (!tool) {
    throw new GscApiError(`Unknown tool: ${name}`, { code: "UNKNOWN_TOOL" });
  }
  const args = assertObject(rawArgs);
  return tool.handler(args, client);
}
