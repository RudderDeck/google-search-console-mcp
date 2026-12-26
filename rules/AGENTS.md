# Google Search Console Plugin Guidelines

- Always call `list_sites` first when the exact verified `siteUrl` (`sc-domain:example.com` vs `https://www.example.com/`) is unknown.
- Ask for explicit user confirmation before executing destructive actions: `delete_site` and `delete_sitemap`.
- Remember that Google Search Console Search Analytics data typically lags by 2–3 days; default date ranges automatically end 3 days ago.
- Respect URL Inspection API quotas (~2,000 inspections per day per property). Use `batch_inspect_urls` with targeted URL lists instead of inspecting entire sitemaps blindly.
- Note that `add_site` only supports URL-prefix properties (e.g., `https://www.example.com/`); Domain properties (`sc-domain:...`) must be added and DNS-verified in the Search Console UI.
- Never print, log, or echo `GSC_CREDENTIALS` raw JSON contents, service account private keys, `GSC_CLIENT_SECRET`, `GSC_REFRESH_TOKEN`, or OAuth Bearer access tokens.
