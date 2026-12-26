import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SCOPE = "https://www.googleapis.com/auth/webmasters";
export const READONLY_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const DEFAULT_TOKEN_URL = "https://oauth2.googleapis.com/token";
const JWT_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:jwt-bearer";
const TOKEN_REFRESH_SKEW_MS = 60_000;
const TEMPLATE_RE = /^\$\{[^}]+\}$/;

export class GscApiError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, status?: number, reason?: string, method?: string }} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = "GscApiError";
    if (options.code !== undefined) this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
    if (options.reason !== undefined) this.reason = options.reason;
    if (options.method !== undefined) this.method = options.method;
  }
}

/**
 * Returns true if a credential string is empty, non-string, or an unresolved `${VAR}` placeholder.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isUnconfiguredSecret(value) {
  if (typeof value !== "string") {
    return true;
  }
  const trimmed = value.trim();
  return trimmed === "" || TEMPLATE_RE.test(trimmed);
}

/**
 * Redact known secret values and common OAuth/JWT token patterns from an error string.
 *
 * @param {unknown} text
 * @param {Array<string | undefined | null>} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  let result = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret !== "string") continue;
    const trimmed = secret.trim();
    if (trimmed.length < 4) continue;
    result = result.split(trimmed).join("***");
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      result = result.split(encoded).join("***");
    }
  }
  result = result.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]"
  );
  result = result.replace(/ya29\.[A-Za-z0-9._-]+/g, "ya29.***");
  result = result.replace(/1\/\/[A-Za-z0-9._-]+/g, "1//***");
  result = result.replace(/GOCSPX-[A-Za-z0-9._-]+/g, "GOCSPX-***");
  result = result.replace(
    /(access_token|refresh_token|client_secret|assertion|id_token)=[^&\s"']+/gi,
    "$1=***"
  );
  result = result.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***");
  return result;
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function expandHome(filePath) {
  if (filePath.startsWith("~/") || filePath === "~") {
    return path.join(os.homedir(), filePath.slice(1));
  }
  return filePath;
}

export function getDefaultAdcPath(env = process.env, platform = process.platform) {
  if (platform === "win32") {
    const appData = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "gcloud", "application_default_credentials.json");
  }
  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(configHome, "gcloud", "application_default_credentials.json");
}

/**
 * Create a signed RS256 JWT assertion for a Google Cloud Service Account.
 *
 * @param {{ client_email: string, private_key: string, token_uri?: string }} serviceAccount
 * @param {string} [scope]
 * @param {number} [nowSeconds]
 * @param {string} [audience]
 * @returns {string}
 */
export function createJwtAssertion(
  serviceAccount,
  scope = DEFAULT_SCOPE,
  nowSeconds = Math.floor(Date.now() / 1000),
  audience
) {
  if (!serviceAccount?.client_email || !serviceAccount?.private_key) {
    throw new GscApiError(
      'Invalid service account JSON: "client_email" and "private_key" are required.',
      { code: "INVALID_CREDENTIALS" }
    );
  }

  const aud = audience || serviceAccount.token_uri || DEFAULT_TOKEN_URL;
  const header = { alg: "RS256", typ: "JWT" };
  const payload = {
    iss: serviceAccount.client_email,
    scope,
    aud,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  };

  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;

  const privateKeyPem = String(serviceAccount.private_key).replace(/\\n/g, "\n");
  let signature;
  try {
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(signingInput);
    signer.end();
    signature = signer.sign(privateKeyPem);
  } catch (err) {
    throw new GscApiError(
      `Failed to sign service account JWT assertion: ${redactSecrets(
        err instanceof Error ? err.message : String(err),
        [privateKeyPem]
      )}`,
      { code: "INVALID_CREDENTIALS" }
    );
  }

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function stripBom(text) {
  return typeof text === "string" ? text.replace(/^\uFEFF/, "") : String(text ?? "");
}

function parseJsonCredential(raw, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch {
    throw new GscApiError(
      `Could not parse credential JSON from ${sourceLabel}.`,
      { code: "INVALID_CREDENTIALS" }
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new GscApiError(
      `Credential JSON from ${sourceLabel} must be a JSON object.`,
      { code: "INVALID_CREDENTIALS" }
    );
  }
  return parsed;
}

function stripWrappingQuotes(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1).trim();
    }
  }
  return value;
}

function normalizePathCandidate(raw) {
  let candidate = stripWrappingQuotes(stripBom(raw).trim());
  if (candidate.startsWith("file://")) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      // Keep original candidate so error message reports what was passed.
    }
  }
  return expandHome(candidate);
}

function resolveExistingPath(candidate) {
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  if (candidate.includes("\\ ")) {
    const unescaped = candidate.replace(/\\ /g, " ");
    if (fs.existsSync(unescaped)) {
      return unescaped;
    }
  }
  return null;
}

function isLikelyBase64Json(value) {
  if (value.length < 16) return false;
  if (!/^[A-Za-z0-9+/=\s_-]+$/.test(value)) return false;
  if (value.includes(path.sep) || (value.includes("/") && fs.existsSync(expandHome(value)))) {
    return false;
  }
  try {
    const normalized = value.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8").trim();
    return decoded.startsWith("{") && decoded.endsWith("}");
  } catch {
    return false;
  }
}

function loadCredentialInput(rawInput) {
  const trimmed = stripBom(rawInput).trim();
  if (trimmed.startsWith("{")) {
    return parseJsonCredential(trimmed, "inline JSON");
  }

  const expanded = normalizePathCandidate(trimmed);
  const existingPath = resolveExistingPath(expanded);
  if (existingPath) {
    let content;
    try {
      content = fs.readFileSync(existingPath, "utf8");
    } catch (err) {
      throw new GscApiError(
        `Failed to read credential file "${existingPath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
        { code: "INVALID_CREDENTIALS" }
      );
    }
    return parseJsonCredential(content, `file "${existingPath}"`);
  }

  if (isLikelyBase64Json(trimmed)) {
    const normalized = trimmed.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    const decoded = Buffer.from(normalized, "base64").toString("utf8");
    return parseJsonCredential(decoded, "base64-encoded JSON");
  }

  throw new GscApiError(
    `Google credentials file not found: "${expanded}". Provide a valid file path (e.g. ~/.config/gcloud/my-key.json) or paste the raw JSON content.`,
    { code: "INVALID_CREDENTIALS" }
  );
}

/**
 * Zero-dependency Google OAuth 2.0 / Service Account / ADC token provider.
 */
export class GoogleAuthProvider {
  /**
   * @param {{
   *   accessToken?: string,
   *   credentials?: string,
   *   serviceAccountKey?: string,
   *   clientId?: string,
   *   clientSecret?: string,
   *   refreshToken?: string,
   *   scope?: string,
   *   tokenUrl?: string,
   *   adcPath?: string,
   *   disableAdc?: boolean,
   *   timeoutMs?: number,
   *   fetchImpl?: typeof fetch,
   *   now?: () => number
   * }} [options]
   */
  constructor(options = {}) {
    this.accessToken =
      options.accessToken !== undefined
        ? options.accessToken
        : process.env.GSC_ACCESS_TOKEN || process.env.GOOGLE_ACCESS_TOKEN;

    this.serviceAccountKey =
      options.credentials !== undefined
        ? options.credentials
        : options.serviceAccountKey !== undefined
          ? options.serviceAccountKey
          : process.env.GSC_CREDENTIALS ||
            process.env.GSC_SERVICE_ACCOUNT_KEY ||
            process.env.GOOGLE_APPLICATION_CREDENTIALS;

    this.clientId =
      options.clientId !== undefined ? options.clientId : process.env.GSC_CLIENT_ID;
    this.clientSecret =
      options.clientSecret !== undefined
        ? options.clientSecret
        : process.env.GSC_CLIENT_SECRET;
    this.refreshToken =
      options.refreshToken !== undefined
        ? options.refreshToken
        : process.env.GSC_REFRESH_TOKEN;

    this.scope =
      options.scope !== undefined
        ? options.scope
        : process.env.GSC_OAUTH_SCOPE || DEFAULT_SCOPE;
    this.tokenUrl =
      options.tokenUrl !== undefined
        ? options.tokenUrl
        : process.env.GSC_TOKEN_URL || DEFAULT_TOKEN_URL;

    this.adcPath = options.adcPath || getDefaultAdcPath();
    this.disableAdc = Boolean(options.disableAdc);
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());

    /** @type {{ token: string, expiresAtMs: number, mode: string } | null} */
    this.#cached = null;
    /** @type {Promise<{ token: string, mode: string }> | null} */
    this.#inflight = null;
    this.#lastMode = null;
  }

  #cached;
  #inflight;
  #lastMode;

  /**
   * Collect known configured secret strings for error redaction.
   * @returns {string[]}
   */
  getSecretsForRedaction() {
    const out = [];
    for (const candidate of [
      this.accessToken,
      this.clientSecret,
      this.refreshToken,
      this.#cached?.token,
    ]) {
      if (!isUnconfiguredSecret(candidate)) {
        out.push(candidate.trim());
      }
    }
    return out;
  }

  /**
   * Clear any cached OAuth access token (for example, after receiving HTTP 401).
   */
  invalidateToken() {
    if (this.#cached?.mode !== "access_token") {
      this.#cached = null;
    }
  }

  /**
   * Returns true if the active/resolved credential mode can be refreshed automatically.
   */
  canRefresh() {
    const mode = this.#lastMode;
    return mode !== "access_token" && mode !== null;
  }

  /**
   * Return a valid OAuth 2.0 Bearer access token, refreshing and caching as needed.
   *
   * @returns {Promise<string>}
   */
  async getAccessToken() {
    if (!isUnconfiguredSecret(this.accessToken)) {
      const token = this.accessToken.trim();
      this.#lastMode = "access_token";
      this.#cached = { token, expiresAtMs: Number.POSITIVE_INFINITY, mode: "access_token" };
      return token;
    }

    if (
      this.#cached &&
      this.now() < this.#cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS
    ) {
      return this.#cached.token;
    }

    if (!this.#inflight) {
      this.#inflight = this.#fetchFreshToken()
        .then((result) => {
          this.#lastMode = result.mode;
          return result;
        })
        .finally(() => {
          this.#inflight = null;
        });
    }

    const { token } = await this.#inflight;
    return token;
  }

  async #fetchFreshToken() {
    // Priority 2: Explicit Service Account / authorized_user JSON (path, inline JSON, or base64)
    if (!isUnconfiguredSecret(this.serviceAccountKey)) {
      const creds = loadCredentialInput(this.serviceAccountKey);
      return this.#exchangeCredentialObject(creds, "GSC_CREDENTIALS");
    }

    // Priority 3: Explicit OAuth 2.0 client credentials + refresh token
    const hasClientId = !isUnconfiguredSecret(this.clientId);
    const hasClientSecret = !isUnconfiguredSecret(this.clientSecret);
    const hasRefreshToken = !isUnconfiguredSecret(this.refreshToken);

    if (hasClientId || hasClientSecret || hasRefreshToken) {
      if (!hasClientId || !hasClientSecret || !hasRefreshToken) {
        const missing = [];
        if (!hasClientId) missing.push("GSC_CLIENT_ID");
        if (!hasClientSecret) missing.push("GSC_CLIENT_SECRET");
        if (!hasRefreshToken) missing.push("GSC_REFRESH_TOKEN");
        throw new GscApiError(
          `Incomplete OAuth 2.0 configuration. Missing: ${missing.join(", ")}. Run "npm run auth" to obtain a refresh token or configure a Service Account key instead.`,
          { code: "MISSING_CREDENTIALS" }
        );
      }
      return this.#exchangeRefreshToken({
        clientId: this.clientId.trim(),
        clientSecret: this.clientSecret.trim(),
        refreshToken: this.refreshToken.trim(),
        tokenUrl: this.tokenUrl,
        mode: "oauth2",
      });
    }

    // Priority 4: Automatic Google Cloud Application Default Credentials (ADC)
    if (!this.disableAdc && this.adcPath && fs.existsSync(this.adcPath)) {
      const raw = fs.readFileSync(this.adcPath, "utf8");
      const creds = parseJsonCredential(raw, `ADC file "${this.adcPath}"`);
      return this.#exchangeCredentialObject(creds, "gcloud_adc");
    }

    // Priority 5: Missing credentials
    throw new GscApiError(
      "Google Search Console credentials are not configured. Configure one of:\n" +
        "1. Plugin Settings (easiest): set GSC_CREDENTIALS to the path of a Service Account JSON key or OAuth authorized_user JSON file (or paste the raw JSON).\n" +
        "2. Personal OAuth 2.0 login: run `npm run auth -- --client-json <oauth-client.json>` to generate `~/.config/gsc-mcp/credentials.json`, then paste that file path into GSC_CREDENTIALS.\n" +
        "3. gcloud ADC: run `gcloud auth application-default login --scopes=https://www.googleapis.com/auth/webmasters`.",
      { code: "MISSING_CREDENTIALS" }
    );
  }

  async #exchangeCredentialObject(creds, sourceLabel) {
    const type = creds.type;
    if (type === "service_account" || (!type && creds.private_key && creds.client_email)) {
      const tokenUrl = this.#resolveTokenUrl(creds.token_uri);
      const nowSeconds = Math.floor(this.now() / 1000);
      const assertion = createJwtAssertion(creds, this.scope, nowSeconds, tokenUrl);
      const params = new URLSearchParams({
        grant_type: JWT_GRANT_TYPE,
        assertion,
      });
      return this.#requestToken(tokenUrl, params, "service_account", [
        creds.private_key,
        assertion,
      ]);
    }

    if (
      type === "authorized_user" ||
      (!type && creds.client_id && creds.client_secret && creds.refresh_token)
    ) {
      return this.#exchangeRefreshToken({
        clientId: String(creds.client_id),
        clientSecret: String(creds.client_secret),
        refreshToken: String(creds.refresh_token),
        tokenUrl: this.#resolveTokenUrl(creds.token_uri),
        mode: sourceLabel === "gcloud_adc" ? "adc" : "authorized_user",
      });
    }

    if (creds.installed || creds.web) {
      throw new GscApiError(
        `This file is a Google Cloud OAuth Client config (missing a refresh token). Run 'npm run auth -- --client-json <path-to-this-file>' to sign in once and generate a credentials JSON file, or provide a Service Account JSON key instead.`,
        { code: "INVALID_CREDENTIALS" }
      );
    }

    throw new GscApiError(
      `Unsupported credential type "${String(type ?? "unknown")}" in ${sourceLabel}. Expected "service_account" or "authorized_user".`,
      { code: "INVALID_CREDENTIALS" }
    );
  }

  #resolveTokenUrl(candidate) {
    if (this.tokenUrl && this.tokenUrl !== DEFAULT_TOKEN_URL) {
      return this.tokenUrl;
    }
    return candidate || DEFAULT_TOKEN_URL;
  }

  async #exchangeRefreshToken({ clientId, clientSecret, refreshToken, tokenUrl, mode }) {
    const params = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    });
    return this.#requestToken(tokenUrl, params, mode, [clientSecret, refreshToken]);
  }

  async #requestToken(tokenUrl, formParams, mode, extraSecrets = []) {
    let response;
    try {
      response = await this.fetchImpl(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: formParams.toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        [...this.getSecretsForRedaction(), ...extraSecrets]
      );
      throw new GscApiError(`Failed to reach Google OAuth token endpoint: ${msg}`, {
        code: "NETWORK_ERROR",
        method: tokenUrl,
      });
    }

    const rawText = await response.text();
    let data = {};
    if (rawText.trim() !== "") {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = {};
      }
    }

    if (!response.ok || typeof data.access_token !== "string" || data.access_token === "") {
      const detail =
        data.error_description || data.error || rawText || `HTTP ${response.status}`;
      const safeDetail = redactSecrets(detail, [
        ...this.getSecretsForRedaction(),
        ...extraSecrets,
      ]);
      throw new GscApiError(
        `Google OAuth token exchange failed (${mode}, HTTP ${response.status}): ${safeDetail}`,
        {
          code: "AUTH_ERROR",
          status: response.status,
          reason: typeof data.error === "string" ? data.error : undefined,
        }
      );
    }

    const expiresInSeconds =
      typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 3600;
    const expiresAtMs = this.now() + expiresInSeconds * 1000;

    this.#cached = {
      token: data.access_token,
      expiresAtMs,
      mode,
    };

    return { token: data.access_token, mode };
  }
}
