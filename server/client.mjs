import { GoogleAuthProvider, GscApiError, redactSecrets } from "./auth.mjs";

export const DEFAULT_WEBMASTERS_BASE_URL =
  "https://searchconsole.googleapis.com/webmasters/v3";
export const DEFAULT_INSPECTION_BASE_URL =
  "https://searchconsole.googleapis.com/v1";

/**
 * Zero-dependency REST client for the Google Search Console API.
 */
export class GscClient {
  /**
   * @param {{
   *   authProvider?: GoogleAuthProvider,
   *   accessToken?: string,
   *   serviceAccountKey?: string,
   *   clientId?: string,
   *   clientSecret?: string,
   *   refreshToken?: string,
   *   scope?: string,
   *   tokenUrl?: string,
   *   adcPath?: string,
   *   disableAdc?: boolean,
   *   webmastersBaseUrl?: string,
   *   inspectionBaseUrl?: string,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch
   * }} [options]
   */
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.webmastersBaseUrl = String(
      options.webmastersBaseUrl ||
        process.env.GSC_WEBMASTERS_BASE_URL ||
        DEFAULT_WEBMASTERS_BASE_URL
    ).replace(/\/+$/, "");
    this.inspectionBaseUrl = String(
      options.inspectionBaseUrl ||
        process.env.GSC_INSPECTION_BASE_URL ||
        DEFAULT_INSPECTION_BASE_URL
    ).replace(/\/+$/, "");

    this.auth =
      options.authProvider ??
      new GoogleAuthProvider({
        accessToken: options.accessToken,
        serviceAccountKey: options.serviceAccountKey,
        clientId: options.clientId,
        clientSecret: options.clientSecret,
        refreshToken: options.refreshToken,
        scope: options.scope,
        tokenUrl: options.tokenUrl,
        adcPath: options.adcPath,
        disableAdc: options.disableAdc,
        timeoutMs: this.timeoutMs,
        fetchImpl: this.fetchImpl,
      });
  }

  async #request(httpMethod, url, { body, apiMethod, retried401 = false } = {}) {
    const token = await this.auth.getAccessToken();
    const secrets = [...this.auth.getSecretsForRedaction(), token];

    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    };

    /** @type {RequestInit} */
    const init = {
      method: httpMethod,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };

    if (body !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      init.body = JSON.stringify(body);
    }

    let response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        secrets
      );
      throw new GscApiError(
        `Google Search Console API request failed (${apiMethod || httpMethod}): ${msg}`,
        { code: "NETWORK_ERROR", method: apiMethod }
      );
    }

    if (response.status === 401 && !retried401 && this.auth.canRefresh()) {
      this.auth.invalidateToken();
      return this.#request(httpMethod, url, { body, apiMethod, retried401: true });
    }

    if (response.status === 204) {
      return null;
    }

    const rawText = await response.text();
    let parsed = null;
    if (rawText.trim() !== "") {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      const apiErr = parsed && typeof parsed === "object" ? parsed.error : null;
      const errMessage =
        (apiErr && typeof apiErr.message === "string" && apiErr.message) ||
        (rawText.trim() !== "" ? rawText.trim().slice(0, 500) : `HTTP ${response.status}`);
      const reason =
        apiErr && Array.isArray(apiErr.errors) && apiErr.errors[0]?.reason
          ? String(apiErr.errors[0].reason)
          : apiErr && typeof apiErr.status === "string"
            ? apiErr.status
            : undefined;

      throw new GscApiError(
        `Google Search Console API error (${apiMethod || httpMethod}, HTTP ${response.status}): ${redactSecrets(
          errMessage,
          secrets
        )}`,
        {
          code: "API_ERROR",
          status: response.status,
          reason,
          method: apiMethod,
        }
      );
    }

    return parsed;
  }

  // --- Sites ---

  async listSites() {
    const url = `${this.webmastersBaseUrl}/sites`;
    return (await this.#request("GET", url, { apiMethod: "sites.list" })) ?? {};
  }

  async getSite(siteUrl) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(siteUrl)}`;
    return this.#request("GET", url, { apiMethod: "sites.get" });
  }

  async addSite(siteUrl) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(siteUrl)}`;
    await this.#request("PUT", url, { apiMethod: "sites.add" });
    return { siteUrl, status: "added" };
  }

  async deleteSite(siteUrl) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(siteUrl)}`;
    await this.#request("DELETE", url, { apiMethod: "sites.delete" });
    return { siteUrl, status: "deleted" };
  }

  // --- Sitemaps ---

  async listSitemaps(siteUrl, { sitemapIndex } = {}) {
    const url = new URL(
      `${this.webmastersBaseUrl}/sites/${encodeURIComponent(siteUrl)}/sitemaps`
    );
    if (sitemapIndex) {
      url.searchParams.set("sitemapIndex", sitemapIndex);
    }
    return (
      (await this.#request("GET", url.toString(), { apiMethod: "sitemaps.list" })) ?? {}
    );
  }

  async getSitemap(siteUrl, feedpath) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(
      siteUrl
    )}/sitemaps/${encodeURIComponent(feedpath)}`;
    return this.#request("GET", url, { apiMethod: "sitemaps.get" });
  }

  async submitSitemap(siteUrl, feedpath) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(
      siteUrl
    )}/sitemaps/${encodeURIComponent(feedpath)}`;
    await this.#request("PUT", url, { apiMethod: "sitemaps.submit" });
    return { siteUrl, feedpath, status: "submitted" };
  }

  async deleteSitemap(siteUrl, feedpath) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(
      siteUrl
    )}/sitemaps/${encodeURIComponent(feedpath)}`;
    await this.#request("DELETE", url, { apiMethod: "sitemaps.delete" });
    return { siteUrl, feedpath, status: "deleted" };
  }

  // --- Search Analytics ---

  async searchAnalytics(siteUrl, body) {
    const url = `${this.webmastersBaseUrl}/sites/${encodeURIComponent(
      siteUrl
    )}/searchAnalytics/query`;
    return (
      (await this.#request("POST", url, {
        body,
        apiMethod: "searchAnalytics.query",
      })) ?? { rows: [] }
    );
  }

  // --- URL Inspection ---

  async inspectUrl({ siteUrl, inspectionUrl, languageCode = "en-US" }) {
    const url = `${this.inspectionBaseUrl}/urlInspection/index:inspect`;
    return this.#request("POST", url, {
      body: {
        siteUrl,
        inspectionUrl,
        languageCode,
      },
      apiMethod: "urlInspection.index.inspect",
    });
  }
}
