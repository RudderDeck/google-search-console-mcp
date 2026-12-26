#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DEFAULT_SCOPE, DEFAULT_TOKEN_URL, READONLY_SCOPE } from "./auth.mjs";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const DEFAULT_OUTPUT_PATH = path.join(os.homedir(), ".config", "gsc-mcp", "credentials.json");

function expandHome(filePath) {
  if (filePath.startsWith("~/") || filePath === "~") {
    return path.join(os.homedir(), filePath.slice(1));
  }
  return filePath;
}

function parseArgs(argv) {
  const args = {
    clientJson: "",
    clientId: process.env.GSC_CLIENT_ID || "",
    clientSecret: process.env.GSC_CLIENT_SECRET || "",
    output: DEFAULT_OUTPUT_PATH,
    readonly: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--client-json" && argv[i + 1]) {
      args.clientJson = argv[++i];
    } else if (flag === "--client-id" && argv[i + 1]) {
      args.clientId = argv[++i];
    } else if (flag === "--client-secret" && argv[i + 1]) {
      args.clientSecret = argv[++i];
    } else if (flag === "--output" && argv[i + 1]) {
      args.output = expandHome(argv[++i]);
    } else if (flag === "--readonly") {
      args.readonly = true;
    } else if (flag === "--help" || flag === "-h") {
      args.help = true;
    }
  }
  return args;
}

function loadClientJson(filePath) {
  const resolved = expandHome(filePath.trim().replace(/^["']|["']$/g, ""));
  if (!fs.existsSync(resolved)) {
    throw new Error(`OAuth client JSON file not found: "${resolved}"`);
  }
  const raw = fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, "");
  const parsed = JSON.parse(raw);
  const section = parsed.installed || parsed.web || parsed;
  if (!section?.client_id || !section?.client_secret) {
    throw new Error(
      `Invalid OAuth client JSON "${resolved}": expected "client_id" and "client_secret" (under "installed" or "web").`
    );
  }
  return {
    clientId: String(section.client_id),
    clientSecret: String(section.client_secret),
  };
}

function base64Url(buffer) {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function printHelp() {
  console.log(`Usage: npm run auth -- [options]

Interactive OAuth 2.0 helper that signs you in once and saves a reusable
authorized_user JSON file you can paste into Antigravity's single
"Google Credentials JSON" field.

Options:
  --client-json <path>      Path to Google Cloud downloaded OAuth Client JSON file
  --client-id <id>          Google OAuth 2.0 Desktop client ID (or set GSC_CLIENT_ID)
  --client-secret <secret>  Google OAuth 2.0 client secret (or set GSC_CLIENT_SECRET)
  --output <path>           Where to save credentials JSON (default: ~/.config/gsc-mcp/credentials.json)
  --readonly                Request read-only scope (webmasters.readonly)
  -h, --help                Show this help message
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  if (args.clientJson) {
    const loaded = loadClientJson(args.clientJson);
    args.clientId = loaded.clientId;
    args.clientSecret = loaded.clientSecret;
  }

  if (!args.clientId || !args.clientSecret) {
    console.error(
      "Error: Missing OAuth 2.0 client credentials.\n" +
        "Pass --client-json <path-to-oauth-client.json>, or set GSC_CLIENT_ID and GSC_CLIENT_SECRET.\n" +
        "Create a Desktop App OAuth 2.0 client in Google Cloud Console > APIs & Services > Credentials."
    );
    process.exit(1);
  }

  const scope = args.readonly ? READONLY_SCOPE : DEFAULT_SCOPE;
  const state = base64Url(crypto.randomBytes(16));
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(
    crypto.createHash("sha256").update(codeVerifier).digest()
  );

  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const consentUrl = new URL(AUTH_URL);
  consentUrl.searchParams.set("client_id", args.clientId);
  consentUrl.searchParams.set("redirect_uri", redirectUri);
  consentUrl.searchParams.set("response_type", "code");
  consentUrl.searchParams.set("scope", scope);
  consentUrl.searchParams.set("access_type", "offline");
  consentUrl.searchParams.set("prompt", "consent");
  consentUrl.searchParams.set("state", state);
  consentUrl.searchParams.set("code_challenge", codeChallenge);
  consentUrl.searchParams.set("code_challenge_method", "S256");

  console.log("\nOpen this URL in your browser to authorize Google Search Console access:\n");
  console.log(consentUrl.toString());
  console.log("\nWaiting for OAuth callback on", redirectUri, "...\n");

  const code = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close();
      reject(new Error("Timed out after 5 minutes waiting for OAuth callback."));
    }, 5 * 60 * 1000);

    server.on("request", (req, res) => {
      const reqUrl = new URL(req.url || "/", redirectUri);
      if (reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
      }

      const returnedError = reqUrl.searchParams.get("error");
      const returnedState = reqUrl.searchParams.get("state");
      const returnedCode = reqUrl.searchParams.get("code");

      if (returnedError) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<h1>Authorization failed</h1><p>${returnedError.replace(/[<>&"]/g, "")}</p>`
        );
        clearTimeout(timer);
        server.close();
        reject(new Error(`OAuth authorization failed: ${returnedError}`));
        return;
      }

      if (returnedState !== state || !returnedCode) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<h1>Invalid OAuth callback</h1><p>State mismatch or missing code.</p>");
        clearTimeout(timer);
        server.close();
        reject(new Error("OAuth callback state mismatch or missing authorization code."));
        return;
      }

      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        "<h1>Authorization complete</h1><p>You can close this tab and return to your terminal.</p>"
      );
      clearTimeout(timer);
      server.close();
      resolve(returnedCode);
    });
  });

  const body = new URLSearchParams({
    code,
    client_id: args.clientId,
    client_secret: args.clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
    code_verifier: codeVerifier,
  });

  const response = await fetch(DEFAULT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.refresh_token) {
    console.error(
      "Token exchange failed:",
      data.error_description || data.error || `HTTP ${response.status}`
    );
    if (response.ok && !data.refresh_token) {
      console.error(
        "Google did not return a refresh_token. Revoke prior access at https://myaccount.google.com/permissions and re-run."
      );
    }
    process.exit(1);
  }

  const credentials = {
    type: "authorized_user",
    client_id: args.clientId,
    client_secret: args.clientSecret,
    refresh_token: data.refresh_token,
  };

  const outDir = path.dirname(args.output);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(args.output, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  console.log("Success! Saved OAuth credentials to:\n");
  console.log(`  ${args.output}\n`);
  console.log(
    "Paste that single file path into Antigravity's Google Search Console plugin field:\n" +
      "  Google Credentials JSON (File Path or JSON)\n" +
      "\n(Keep this file private and never commit it to git.)"
  );
}

main().catch((err) => {
  console.error("Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
