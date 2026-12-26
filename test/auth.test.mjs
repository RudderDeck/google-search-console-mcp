import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_SCOPE,
  GoogleAuthProvider,
  GscApiError,
  createJwtAssertion,
  isUnconfiguredSecret,
  redactSecrets,
} from "../server/auth.mjs";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const SAMPLE_SA = {
  type: "service_account",
  client_email: "gsc-bot@example-project.iam.gserviceaccount.com",
  private_key: privateKey,
  token_uri: "https://oauth2.googleapis.com/token",
};

function mockJsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

test("isUnconfiguredSecret detects empty and placeholder template values", () => {
  assert.equal(isUnconfiguredSecret(undefined), true);
  assert.equal(isUnconfiguredSecret(null), true);
  assert.equal(isUnconfiguredSecret(""), true);
  assert.equal(isUnconfiguredSecret("   "), true);
  assert.equal(isUnconfiguredSecret("${GSC_CLIENT_ID}"), true);
  assert.equal(isUnconfiguredSecret("my-real-value"), false);
});

test("redactSecrets hides explicit secrets and OAuth/PEM patterns", () => {
  const secret = "super-secret-value-123";
  const text = `Failed with ${secret}, ya29.abcDEF123, 1//refreshXYZ, GOCSPX-secretABC, Bearer tok12345, access_token=tok999 and ${privateKey}`;
  const out = redactSecrets(text, [secret]);
  assert.equal(out.includes(secret), false);
  assert.equal(out.includes("ya29.abcDEF123"), false);
  assert.equal(out.includes("1//refreshXYZ"), false);
  assert.equal(out.includes("GOCSPX-secretABC"), false);
  assert.equal(out.includes("tok12345"), false);
  assert.equal(out.includes("tok999"), false);
  assert.equal(out.includes("PRIVATE KEY-----"), false);
  assert.match(out, /\[REDACTED_PRIVATE_KEY\]/);
});

test("createJwtAssertion signs a valid RS256 JWT verifiable with public key", () => {
  const nowSec = 1_700_000_000;
  const jwt = createJwtAssertion(SAMPLE_SA, DEFAULT_SCOPE, nowSec);
  const parts = jwt.split(".");
  assert.equal(parts.length, 3);

  const [headerB64, payloadB64, sigB64] = parts;
  const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));

  assert.deepEqual(header, { alg: "RS256", typ: "JWT" });
  assert.equal(payload.iss, SAMPLE_SA.client_email);
  assert.equal(payload.scope, DEFAULT_SCOPE);
  assert.equal(payload.aud, SAMPLE_SA.token_uri);
  assert.equal(payload.iat, nowSec);
  assert.equal(payload.exp, nowSec + 3600);

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  assert.equal(verifier.verify(publicKey, Buffer.from(sigB64, "base64url")), true);
});

test("GoogleAuthProvider supports direct accessToken without network calls", async () => {
  let called = false;
  const provider = new GoogleAuthProvider({
    accessToken: "ya29.direct-token",
    disableAdc: true,
    fetchImpl: async () => {
      called = true;
      throw new Error("should not call fetch");
    },
  });

  const token = await provider.getAccessToken();
  assert.equal(token, "ya29.direct-token");
  assert.equal(called, false);
  assert.equal(provider.canRefresh(), false);
});

test("GoogleAuthProvider exchanges inline, file, and base64 Service Account JSON and caches tokens", async () => {
  let calls = 0;
  let nowMs = 1_700_000_000_000;
  const fakeFetch = async (url, init) => {
    calls += 1;
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(init.method, "POST");
    assert.match(init.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
    return mockJsonResponse({ access_token: `ya29.sa-token-${calls}`, expires_in: 3600 });
  };

  // Inline JSON + caching + invalidation
  const inlineProvider = new GoogleAuthProvider({
    serviceAccountKey: JSON.stringify(SAMPLE_SA),
    disableAdc: true,
    fetchImpl: fakeFetch,
    now: () => nowMs,
  });

  const t1 = await inlineProvider.getAccessToken();
  const t2 = await inlineProvider.getAccessToken();
  assert.equal(t1, "ya29.sa-token-1");
  assert.equal(t2, "ya29.sa-token-1");
  assert.equal(calls, 1);
  assert.equal(inlineProvider.canRefresh(), true);

  // Advance past expiry skew (3600s - 60s)
  nowMs += 3550 * 1000;
  const t3 = await inlineProvider.getAccessToken();
  assert.equal(t3, "ya29.sa-token-2");
  assert.equal(calls, 2);

  // Explicit invalidation forces refresh
  inlineProvider.invalidateToken();
  const t4 = await inlineProvider.getAccessToken();
  assert.equal(t4, "ya29.sa-token-3");
  assert.equal(calls, 3);

  // File path
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc-auth-test-"));
  const keyFile = path.join(tmpDir, "sa.json");
  fs.writeFileSync(keyFile, JSON.stringify(SAMPLE_SA), "utf8");
  try {
    const fileProvider = new GoogleAuthProvider({
      serviceAccountKey: keyFile,
      disableAdc: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(await fileProvider.getAccessToken(), "ya29.sa-token-4");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Base64-encoded JSON
  const b64 = Buffer.from(JSON.stringify(SAMPLE_SA)).toString("base64");
  const b64Provider = new GoogleAuthProvider({
    serviceAccountKey: b64,
    disableAdc: true,
    fetchImpl: fakeFetch,
  });
  assert.equal(await b64Provider.getAccessToken(), "ya29.sa-token-5");
});

test("GoogleAuthProvider exchanges OAuth 2.0 refresh token and ignores placeholder env values", async () => {
  const provider = new GoogleAuthProvider({
    serviceAccountKey: "${GSC_SERVICE_ACCOUNT_KEY}",
    clientId: "cid-123",
    clientSecret: "GOCSPX-my-secret",
    refreshToken: "1//my-refresh-token",
    disableAdc: true,
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      const params = new URLSearchParams(init.body);
      assert.equal(params.get("grant_type"), "refresh_token");
      assert.equal(params.get("client_id"), "cid-123");
      assert.equal(params.get("client_secret"), "GOCSPX-my-secret");
      assert.equal(params.get("refresh_token"), "1//my-refresh-token");
      return mockJsonResponse({ access_token: "ya29.oauth-token", expires_in: 3600 });
    },
  });

  assert.equal(await provider.getAccessToken(), "ya29.oauth-token");
  assert.equal(provider.canRefresh(), true);
});

test("GoogleAuthProvider falls back to ADC file when no explicit credentials are set", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc-adc-test-"));
  const adcFile = path.join(tmpDir, "application_default_credentials.json");
  fs.writeFileSync(
    adcFile,
    JSON.stringify({
      type: "authorized_user",
      client_id: "adc-cid",
      client_secret: "adc-secret",
      refresh_token: "adc-refresh",
    }),
    "utf8"
  );

  try {
    const provider = new GoogleAuthProvider({
      accessToken: "",
      serviceAccountKey: "${GSC_SERVICE_ACCOUNT_KEY}",
      clientId: "${GSC_CLIENT_ID}",
      clientSecret: "${GSC_CLIENT_SECRET}",
      refreshToken: "${GSC_REFRESH_TOKEN}",
      adcPath: adcFile,
      disableAdc: false,
      fetchImpl: async (_url, init) => {
        const params = new URLSearchParams(init.body);
        assert.equal(params.get("client_id"), "adc-cid");
        return mockJsonResponse({ access_token: "ya29.adc-token", expires_in: 3600 });
      },
    });
    assert.equal(await provider.getAccessToken(), "ya29.adc-token");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GoogleAuthProvider throws MISSING_CREDENTIALS and redacts secrets on token error", async () => {
  const missing = new GoogleAuthProvider({
    accessToken: "",
    serviceAccountKey: "${GSC_SERVICE_ACCOUNT_KEY}",
    clientId: "",
    clientSecret: "",
    refreshToken: "",
    disableAdc: true,
  });

  await assert.rejects(
    () => missing.getAccessToken(),
    (err) => err instanceof GscApiError && err.code === "MISSING_CREDENTIALS"
  );

  const failing = new GoogleAuthProvider({
    clientId: "cid",
    clientSecret: "super-secret-client",
    refreshToken: "1//super-refresh-token",
    disableAdc: true,
    fetchImpl: async () =>
      mockJsonResponse(
        {
          error: "invalid_grant",
          error_description: "Bad secret super-secret-client token 1//super-refresh-token",
        },
        400
      ),
  });

  await assert.rejects(
    () => failing.getAccessToken(),
    (err) => {
      assert.equal(err.code, "AUTH_ERROR");
      assert.equal(err.status, 400);
      assert.equal(err.message.includes("super-secret-client"), false);
      assert.equal(err.message.includes("1//super-refresh-token"), false);
      return true;
    }
  );
});

test("GoogleAuthProvider accepts quoted, file://, escaped-space, and BOM-prefixed credential paths", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc path test-"));
  const keyFile = path.join(tmpDir, "my key.json");
  fs.writeFileSync(keyFile, `\uFEFF${JSON.stringify(SAMPLE_SA)}`, "utf8");

  let calls = 0;
  const fakeFetch = async () => {
    calls += 1;
    return mockJsonResponse({ access_token: `ya29.path-tok-${calls}`, expires_in: 3600 });
  };

  try {
    const doubleQuoted = new GoogleAuthProvider({
      credentials: `"${keyFile}"`,
      disableAdc: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(await doubleQuoted.getAccessToken(), "ya29.path-tok-1");

    const singleQuoted = new GoogleAuthProvider({
      credentials: `'${keyFile}'`,
      disableAdc: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(await singleQuoted.getAccessToken(), "ya29.path-tok-2");

    const fileUrl = new GoogleAuthProvider({
      credentials: pathToFileURL(keyFile).href,
      disableAdc: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(await fileUrl.getAccessToken(), "ya29.path-tok-3");

    const escapedSpace = new GoogleAuthProvider({
      credentials: keyFile.replace(/ /g, "\\ "),
      disableAdc: true,
      fetchImpl: fakeFetch,
    });
    assert.equal(await escapedSpace.getAccessToken(), "ya29.path-tok-4");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GoogleAuthProvider supports authorized_user JSON file via credentials and rejects raw OAuth client config", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc-oauth-file-"));
  const authUserFile = path.join(tmpDir, "credentials.json");
  const clientConfigFile = path.join(tmpDir, "client_secret.json");

  fs.writeFileSync(
    authUserFile,
    JSON.stringify({
      type: "authorized_user",
      client_id: "oauth-cid",
      client_secret: "GOCSPX-oauth-secret",
      refresh_token: "1//oauth-refresh",
    }),
    "utf8"
  );
  fs.writeFileSync(
    clientConfigFile,
    JSON.stringify({
      installed: {
        client_id: "raw-cid",
        client_secret: "GOCSPX-raw-secret",
      },
    }),
    "utf8"
  );

  try {
    const authUserProvider = new GoogleAuthProvider({
      credentials: authUserFile,
      disableAdc: true,
      fetchImpl: async (_url, init) => {
        const params = new URLSearchParams(init.body);
        assert.equal(params.get("grant_type"), "refresh_token");
        assert.equal(params.get("client_id"), "oauth-cid");
        return mockJsonResponse({ access_token: "ya29.auth-user-tok", expires_in: 3600 });
      },
    });
    assert.equal(await authUserProvider.getAccessToken(), "ya29.auth-user-tok");

    const clientConfigProvider = new GoogleAuthProvider({
      credentials: clientConfigFile,
      disableAdc: true,
    });
    await assert.rejects(
      () => clientConfigProvider.getAccessToken(),
      (err) =>
        err instanceof GscApiError &&
        err.code === "INVALID_CREDENTIALS" &&
        /npm run auth -- --client-json/i.test(err.message)
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
