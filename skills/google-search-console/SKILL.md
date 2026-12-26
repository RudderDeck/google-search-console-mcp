---
name: google-search-console
description: >-
  Workflows and operational guidance for the Google Search Console MCP server
  (`google-search-console_api`). Use when auditing Google SEO performance,
  managing properties and sitemaps, querying Search Analytics, inspecting URL
  indexing status, finding CTR opportunities or quick wins, detecting keyword
  cannibalization or content decay, investigating traffic drops, splitting
  branded vs non-branded queries, or comparing multiple properties.
---

# Google Search Console Workflows

Use the `google-search-console_api` MCP tools to work with the official Google Search Console API (`webmasters/v3` and `v1/urlInspection/index:inspect`).

## 1. Properties & Access

1. Always start with `list_sites` to retrieve exact verified `siteUrl` strings (`sc-domain:example.com` for domain properties, or `https://www.example.com/` with trailing slash for URL-prefix properties).
2. Use `get_site` to confirm the account's permission level on a property.
3. Use `add_site` only for URL-prefix properties (Google's API does not support adding Domain properties programmatically).
4. Obtain explicit user confirmation before calling `delete_site`.

## 2. Sitemap Audits

- Call `list_sitemaps` to see submitted sitemaps, error/warning counts, and pending status.
- Call `get_sitemap` for submitted/indexed counts and detailed errors on a specific `feedpath`.
- Use `submit_sitemap` to register or refresh an XML sitemap.
- Obtain explicit user confirmation before calling `delete_sitemap`.

## 3. Search Analytics Deep-Dives

- `search_analytics` defaults to the last 28 days ending 3 days ago (accounting for GSC's 2–3 day lag).
- Group with `dimensions`: `["query"]`, `["page"]`, `["query", "page"]`, `["date"]`, `["country"]`, `["device"]`, or `["searchAppearance"]`.
- Use ergonomic shorthand filters (`queryFilter`, `pageFilter`, `countryFilter`, `deviceFilter`) or full `dimensionFilterGroups` for complex queries.
- `countryFilter` expects ISO 3166-1 alpha-3 codes (e.g., `usa`, `jpn`, `gbr`, `deu`).
- Use `dataState: "all"` only when checking fresh unfinalized data; default finalized data is more reliable.

## 4. URL Inspection & Batch Indexing Checks

- Single URL: `inspect_url` returns live index verdict, coverage state, robots/fetch state, canonical URLs, crawl timestamp, mobile usability, and rich results verdict.
- Multiple URLs (1–50): `batch_inspect_urls` runs with bounded concurrency (default 3, max 5) and isolates per-URL errors while reporting aggregate verdict counts.
- Keep batches targeted to respect Google's ~2,000 inspections/day per-property quota.

## 5. SEO Diagnostic Workflows

- **Full site checkup:** `diagnose_site` runs property, sitemap, performance comparison, CTR opportunities, quick wins, and content decay checks in parallel and returns prioritized issues and recommendations.
- **Period comparison:** `compare_periods` compares two windows (default 28d vs prior 28d) overall or broken down by `dimension` to show top gainers and losers.
- **CTR optimization:** `find_ctr_opportunities` finds high-impression items ranking well with below-benchmark CTR, sorted by estimated missed clicks.
- **Striking-distance wins:** `detect_quick_wins` surfaces positions 4–20 with high impressions and upside potential.
- **Cannibalization audit:** `find_cannibalization` scans `["query", "page"]` to find queries where multiple URLs split impressions.
- **Content decay:** `detect_content_decay` compares recent performance against a baseline window (default 90 days earlier) to surface declining pages.
- **Traffic drop triage:** `detect_traffic_drops` analyzes daily clicks against rolling 7-day baselines, detects anomalies, and breaks down top declining pages/queries.
- **Brand vs non-brand:** `brand_split` classifies queries using substring terms or `/regex/flags` patterns.
- **Portfolio view:** `multi_site_overview` aggregates performance across all accessible properties.

## 6. Troubleshooting Authentication

If tools return `MISSING_CREDENTIALS`, `AUTH_ERROR`, or HTTP 401/403:

1. **Service Account (easiest):** Ensure `GSC_CREDENTIALS` in plugin settings points to a valid Service Account JSON file (or raw JSON), the **Google Search Console API** is enabled in Google Cloud, and the service account's `client_email` has been added as a user on the Search Console property.
2. **OAuth 2.0:** Run `npm run auth -- --client-json <oauth-client.json>` to generate `~/.config/gsc-mcp/credentials.json` (`type: "authorized_user"`), then paste that single file path into `GSC_CREDENTIALS`. (Pasting the raw downloaded OAuth Client JSON won't work because it has no refresh token.)
3. **Empty site list (`{}`):** If `list_sites` succeeds but returns no sites, the authenticated Google user or service account `client_email` has not been granted access in Search Console under **Settings > Users and permissions**.
4. **gcloud ADC:** For direct CLI usage without `GSC_CREDENTIALS`, run `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/webmasters`.
5. Never echo `GSC_CREDENTIALS` JSON contents, private keys, client secrets, refresh tokens, or access tokens in output.
