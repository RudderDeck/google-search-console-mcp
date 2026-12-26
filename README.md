# Google Search Console MCP Server

Zero-dependency **Model Context Protocol (MCP)** server and Antigravity plugin for the **Google Search Console API** (`webmasters/v3` and `v1/urlInspection/index:inspect`) with **20 tools**, including **9 built-in SEO diagnostics** for quick wins, CTR opportunities, keyword cannibalization, content decay, and traffic drop detection.

**Documentation:** [rudderdeck.com/mcp/google-search-console](https://rudderdeck.com/mcp/google-search-console?ref=github-gsc)

## Features

- **Zero runtime dependencies** — pure Node.js >= 18 ESM (`node:crypto`, `node:fs`, `node:http`, `node:readline`, `node:test`, built-in `fetch`).
- **Complete Search Console coverage** — site management, sitemaps, Search Analytics (shorthand filters + raw `dimensionFilterGroups`), and URL Inspection (single & concurrent batch).
- **9 high-level SEO diagnostics** — period comparisons, CTR opportunity modeling, striking-distance quick wins, keyword cannibalization, content decay, traffic drop & anomaly detection, brand vs non-brand split, parallel site diagnosis, and multi-site portfolio overview.
- **Flexible Google authentication** — Service Account JSON (file path, inline JSON, or base64), OAuth 2.0 user credentials (built-in PKCE helper `npm run auth`), direct access tokens, or `gcloud` ADC.
- **Safe defaults & secret redaction** — defaults Search Analytics windows to end 3 days ago (accounting for GSC lag), retries once on HTTP 401 token expiry, and never echoes secrets.

## Prerequisites

- **Node.js >= 18.0.0**
- A Google Cloud project with the **Google Search Console API** enabled.
- Access to at least one verified property in [Google Search Console](https://search.google.com/search-console).

## Quick Install

### Antigravity

```bash
git clone https://github.com/RudderDeck/google-search-console-mcp.git
agy plugin install ./google-search-console-mcp
```

### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "google-search-console": {
      "command": "node",
      "args": ["/path/to/google-search-console-mcp/server/index.mjs"],
      "env": {
        "GSC_CREDENTIALS": "/Users/you/.config/gcloud/gsc-key.json"
      }
    }
  }
}
```

### Cursor

Add to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "google-search-console": {
      "command": "node",
      "args": ["/path/to/google-search-console-mcp/server/index.mjs"],
      "env": {
        "GSC_CREDENTIALS": "/Users/you/.config/gcloud/gsc-key.json"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add google-search-console \
  -e GSC_CREDENTIALS=/Users/you/.config/gcloud/gsc-key.json \
  -- node /path/to/google-search-console-mcp/server/index.mjs
```

## Authentication

Pass a file path, inline JSON, or base64 JSON in `GSC_CREDENTIALS`:

- **Service Account (recommended):** Download the JSON key and add its `client_email` in Search Console under **Settings → Users and permissions**.
- **Personal Google OAuth 2.0:** Run `npm run auth -- --client-json ~/Downloads/client_secret.json` (saves `~/.config/gsc-mcp/credentials.json` with mode `0600`).
- **`gcloud` ADC:** Run `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/webmasters`.

## Tools (20)

### 1. Sites (4)

| Tool | API Method | Type | Summary |
| --- | --- | --- | --- |
| `list_sites` | `GET /sites` | Read | List all accessible properties and exact `siteUrl` values. |
| `get_site` | `GET /sites/{siteUrl}` | Read | Retrieve permission level and metadata for a property. |
| `add_site` | `PUT /sites/{siteUrl}` | Write | Add a URL-prefix property (`https://.../`). |
| `delete_site` | `DELETE /sites/{siteUrl}` | Destructive | Remove a property from the account. |

### 2. Sitemaps (4)

| Tool | API Method | Type | Summary |
| --- | --- | --- | --- |
| `list_sitemaps` | `GET /sites/{siteUrl}/sitemaps` | Read | List submitted sitemaps and status counts. |
| `get_sitemap` | `GET /sites/{siteUrl}/sitemaps/{feedpath}` | Read | Detailed status, counts, errors, and warnings for one sitemap. |
| `submit_sitemap` | `PUT /sites/{siteUrl}/sitemaps/{feedpath}` | Write | Submit or re-submit a sitemap URL. |
| `delete_sitemap` | `DELETE /sites/{siteUrl}/sitemaps/{feedpath}` | Destructive | Delete a submitted sitemap. |

### 3. Search Analytics (1)

| Tool | API Method | Type | Summary |
| --- | --- | --- | --- |
| `search_analytics` | `POST /sites/{siteUrl}/searchAnalytics/query` | Read | Flexible query with dimensions, date ranges, shorthand filters, and raw `dimensionFilterGroups`. |

### 4. URL Inspection (2)

| Tool | API Method | Type | Summary |
| --- | --- | --- | --- |
| `inspect_url` | `POST /v1/urlInspection/index:inspect` | Read | Inspect live index verdict, coverage, canonicals, mobile usability, and rich results. |
| `batch_inspect_urls` | Batched `inspect_url` | Read | Concurrent inspection of 1–50 URLs with error isolation and verdict counts. |

### 5. SEO Diagnostics (9)

| Tool | Type | Summary |
| --- | --- | --- |
| `compare_periods` | Read | Compare two windows overall or by dimension to surface top gainers and losers. |
| `find_ctr_opportunities` | Read | High-impression queries/pages below benchmark CTR, ranked by missed clicks. |
| `detect_quick_wins` | Read | Striking-distance items (default positions 4–20) scored by upside opportunity. |
| `find_cannibalization` | Read | Detect queries where multiple URLs split impressions. |
| `detect_content_decay` | Read | Pages losing clicks vs an earlier baseline window (default 90 days ago). |
| `detect_traffic_drops` | Read | Rolling 7-day baseline anomaly and drop detection with optional page/query breakdown. |
| `brand_split` | Read | Segment query performance into branded vs non-branded buckets (substrings or regex). |
| `diagnose_site` | Read | Parallel health check combining access, sitemaps, traffic, CTR, quick wins, and decay. |
| `multi_site_overview` | Read | Portfolio summary and period deltas across all accessible properties. |

## Environment Variables

| Variable | Description |
| --- | --- |
| `GSC_CREDENTIALS` | Primary unified credential field: path, inline JSON, or base64 JSON for a Service Account or OAuth `authorized_user` file. |
| `GSC_SERVICE_ACCOUNT_KEY` | Legacy alias checked if `GSC_CREDENTIALS` is unset. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Standard Google fallback path. |
| `GSC_CLIENT_ID` / `GSC_CLIENT_SECRET` / `GSC_REFRESH_TOKEN` | Optional env-only OAuth 2.0 credentials. |
| `GSC_ACCESS_TOKEN` | Optional direct Bearer access token. |
| `GSC_OAUTH_SCOPE` | Optional scope override (default: `https://www.googleapis.com/auth/webmasters`). |

## Local Development & Testing

```bash
npm test
```

## License

[MIT](./LICENSE)

<p><sub>Independent open-source project by <a href="https://rudderdeck.com/mcp/google-search-console?ref=github-gsc">RudderDeck</a>. Not affiliated with, endorsed by, or sponsored by Google LLC. Google Search Console is a trademark of Google LLC.</sub></p>
