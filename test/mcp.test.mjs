import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createMcpServer } from "../server/mcp.mjs";

function makeTestServer() {
  return createMcpServer({
    name: "google-search-console",
    version: "1.0.0",
    tools: [
      {
        name: "list_sites",
        description: "List sites",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    onCallTool: async (name) => {
      if (name === "list_sites") {
        return { siteEntry: [{ siteUrl: "sc-domain:example.com" }] };
      }
      if (name === "fail_tool") {
        throw new Error("boom");
      }
      const err = new Error(`Unknown tool: ${name}`);
      err.code = "UNKNOWN_TOOL";
      throw err;
    },
  });
}

test("MCP server handles initialize, ping, tools/list, tools/call, notifications, and errors", async () => {
  const server = makeTestServer();

  const init = await server.handleMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    })
  );
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "google-search-console");

  const notif = await server.handleMessage(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
  );
  assert.equal(notif, null);

  const ping = await server.handleMessage(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })
  );
  assert.deepEqual(ping.result, {});

  const list = await server.handleMessage(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" })
  );
  assert.equal(list.result.tools.length, 1);

  const okCall = await server.handleMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "list_sites", arguments: {} },
    })
  );
  assert.equal(okCall.result.isError, false);
  assert.match(okCall.result.content[0].text, /sc-domain:example\.com/);

  const errCall = await server.handleMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "fail_tool", arguments: {} },
    })
  );
  assert.equal(errCall.result.isError, true);
  assert.equal(errCall.result.content[0].text, "boom");

  const unknownCall = await server.handleMessage(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "missing", arguments: {} },
    })
  );
  assert.equal(unknownCall.error.code, -32602);

  const parseErr = await server.handleMessage("{invalid");
  assert.equal(parseErr.error.code, -32700);
});

test("MCP server streams newline-delimited JSON-RPC responses in order", async () => {
  const server = makeTestServer();
  const input = new PassThrough();
  const output = new PassThrough();
  let collected = "";
  output.on("data", (chunk) => {
    collected += chunk.toString("utf8");
  });

  const handle = server.start(input, output);
  input.write('{"jsonrpc":"2.0","id":10,"method":"ping"}\n');
  input.write('{"jsonrpc":"2.0","id":11,"method":"tools/list"}\n');
  input.end();

  await new Promise((resolve) => setImmediate(resolve));
  await handle.flush();
  handle.close();

  const lines = collected.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].id, 10);
  assert.equal(lines[1].id, 11);
});
