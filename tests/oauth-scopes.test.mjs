import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import axios from "axios";
import * as jose from "jose";

const originalEnvironment = { ...process.env };
const temporaryHome = mkdtempSync(join(tmpdir(), "fortnox-scopes-"));
process.env.HOME = temporaryHome;
process.env.USERPROFILE = temporaryHome;
process.env.FORTNOX_CLIENT_ID = "test-client";
process.env.FORTNOX_CLIENT_SECRET = "test-secret";
delete process.env.FORTNOX_REFRESH_TOKEN;
delete process.env.FORTNOX_ACCESS_TOKEN;
delete process.env.FORTNOX_SCOPE;

const { FORTNOX_SCOPES, hasRequiredFortnoxScopes } =
  await import("../dist/auth/credentials.js");
const { EnvVarTokenProvider } = await import("../dist/auth/envVarProvider.js");
const { FortnoxProxyOAuthProvider } =
  await import("../dist/auth/oauthProvider.js");
const { MemoryTokenStorage } = await import("../dist/auth/storage/memory.js");
const { createRemoteServer } = await import("../dist/server/remote.js");

test.after(() => {
  for (const name of [
    "HOME",
    "USERPROFILE",
    "FORTNOX_CLIENT_ID",
    "FORTNOX_CLIENT_SECRET",
    "FORTNOX_REFRESH_TOKEN",
    "FORTNOX_ACCESS_TOKEN",
    "FORTNOX_SCOPE",
  ]) {
    if (originalEnvironment[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnvironment[name];
  }
  rmSync(temporaryHome, { recursive: true, force: true });
});

test("local authorization rejects tokens missing a required scope without deleting them", () => {
  assert.equal(homedir(), temporaryHome);
  for (const scope of [
    "archive",
    "article",
    "assets",
    "bookkeeping",
    "companyinformation",
    "connectfile",
    "costcenter",
    "currency",
    "customer",
    "developerapi",
    "inbox",
    "invoice",
    "noxfinansinvoice",
    "offer",
    "order",
    "payment",
    "price",
    "print",
    "profile",
    "project",
    "salary",
    "settings",
    "supplier",
    "supplierinvoice",
    "timereporting",
    "warehouse",
    "warehousecustomdocument",
  ]) {
    assert.equal(FORTNOX_SCOPES.includes(scope), true, scope);
  }
  const tokenDirectory = join(temporaryHome, ".fortnox-mcp");
  const tokenFile = join(tokenDirectory, "tokens.json");
  mkdirSync(tokenDirectory);
  const tokens = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3600000,
    scope: FORTNOX_SCOPES.join(" "),
    updatedAt: Date.now(),
  };
  writeFileSync(tokenFile, JSON.stringify(tokens));
  assert.equal(new EnvVarTokenProvider().isAuthenticated(), true);
  assert.equal(JSON.parse(readFileSync(tokenFile, "utf8")).scope, tokens.scope);

  tokens.scope = FORTNOX_SCOPES.filter((scope) => scope !== "archive").join(
    " ",
  );
  assert.equal(hasRequiredFortnoxScopes(tokens.scope), false);
  writeFileSync(tokenFile, JSON.stringify(tokens));
  assert.equal(new EnvVarTokenProvider().isAuthenticated(), false);
  assert.equal(existsSync(tokenFile), true);
  assert.deepEqual(JSON.parse(readFileSync(tokenFile, "utf8")), tokens);
});

test("local refresh recovers after a temporary Fortnox error", async (context) => {
  const scope = FORTNOX_SCOPES.join(" ");
  const account = "refresh-retry";
  const tokenDirectory = join(temporaryHome, ".fortnox-mcp");
  const tokenFile = join(tokenDirectory, `tokens-${account}.json`);
  mkdirSync(tokenDirectory, { recursive: true });
  writeFileSync(tokenFile, JSON.stringify({ refreshToken: "original", scope }));
  const provider = new EnvVarTokenProvider(account, false);
  const post = context.mock.method(axios, "post", async (_url, body) => {
    assert.equal(body.get("refresh_token"), "original");
    if (post.mock.callCount() === 0) {
      const error = new axios.AxiosError("Service unavailable");
      error.response = { status: 503 };
      throw error;
    }
    return {
      data: {
        access_token: "renewed-access",
        refresh_token: "rotated-refresh",
        expires_in: 3600,
        scope,
      },
    };
  });

  await assert.rejects(provider.getAccessToken(), { name: "Error" });
  assert.equal(provider.isAuthenticated(), true);
  assert.equal(await provider.getAccessToken(), "renewed-access");
  assert.equal(
    JSON.parse(readFileSync(tokenFile, "utf8")).refreshToken,
    "rotated-refresh",
  );
  assert.equal(post.mock.callCount(), 2);
});

test("local refresh requires reconnect when Fortnox rejects the grant", async (context) => {
  const account = "refresh-rejected";
  const tokenDirectory = join(temporaryHome, ".fortnox-mcp");
  const tokenFile = join(tokenDirectory, `tokens-${account}.json`);
  mkdirSync(tokenDirectory, { recursive: true });
  const tokens = { refreshToken: "revoked", scope: FORTNOX_SCOPES.join(" ") };
  writeFileSync(tokenFile, JSON.stringify(tokens));
  const provider = new EnvVarTokenProvider(account, false);
  const post = context.mock.method(axios, "post", async () => {
    const error = new axios.AxiosError("Bad request");
    error.response = { status: 400, data: { error: "invalid_grant" } };
    throw error;
  });

  await assert.rejects(provider.getAccessToken(), {
    name: "AuthRequiredError",
  });
  assert.equal(provider.isAuthenticated(), false);
  await assert.rejects(provider.getAccessToken(), {
    name: "AuthRequiredError",
  });
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(readFileSync(tokenFile, "utf8")), tokens);
});

test("remote authorization rejects stale access and refresh tokens", async () => {
  const storage = new MemoryTokenStorage();
  const secret = "test-jwt-secret";
  const issuer = "https://example.test";
  const provider = new FortnoxProxyOAuthProvider(secret, issuer, storage);
  const userId = "test-user";
  const clientId = "test-client";
  const signToken = (type) =>
    new jose.SignJWT({ userId, clientId, scopes: [], type })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(issuer)
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(secret));
  const accessToken = await signToken("access");
  const refreshToken = await signToken("refresh");
  const tokens = {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3600000,
    scope: FORTNOX_SCOPES.join(" "),
  };

  await storage.set(userId, tokens);
  assert.equal(
    (await provider.verifyAccessToken(accessToken)).clientId,
    clientId,
  );
  assert.equal(
    (await provider.exchangeRefreshToken({ client_id: clientId }, refreshToken))
      .token_type,
    "Bearer",
  );

  tokens.scope = FORTNOX_SCOPES.filter((scope) => scope !== "inbox").join(" ");
  await storage.set(userId, tokens);
  await assert.rejects(provider.verifyAccessToken(accessToken), {
    errorCode: "invalid_token",
  });
  assert.equal(await storage.get(userId), null);
  await storage.set(userId, tokens);
  await assert.rejects(
    provider.exchangeRefreshToken({ client_id: clientId }, refreshToken),
    { errorCode: "invalid_grant" },
  );
  assert.equal(await storage.get(userId), null);
});

test("remote MCP enforces company tool policy and accepts explicitly allowed large uploads", async (context) => {
  const originalPolicy = process.env.FORTNOX_TOOL_POLICY;
  process.env.FORTNOX_TOOL_POLICY = JSON.stringify({
    remote: {
      42: {
        tools: ["fortnox_call_api_operation", "fortnox_get_voucher"],
        operations: ["ArchiveController_doCreate"],
      },
      43: { tools: ["fortnox_get_voucher"] },
    },
  });
  context.after(() => {
    if (originalPolicy === undefined) delete process.env.FORTNOX_TOOL_POLICY;
    else process.env.FORTNOX_TOOL_POLICY = originalPolicy;
  });
  const storage = new MemoryTokenStorage();
  const secret = "test-jwt-secret";
  const issuer = "https://example.test";
  const userId = "test-user";
  await storage.set(userId, {
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3600000,
    scope: FORTNOX_SCOPES.join(" "),
  });
  const token = await new jose.SignJWT({
    userId,
    clientId: "test-client",
    scopes: [],
    type: "access",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer)
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(secret));
  const app = createRemoteServer({
    serverUrl: issuer,
    jwtSecret: secret,
    tokenStorage: storage,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/mcp/`;
  const originalAdapter = axios.defaults.adapter;
  let uploadedFile;
  let databaseNumber = "43";
  axios.defaults.adapter = async (config) => {
    if (config.url.endsWith("/3/companyinformation")) {
      return {
        data: { CompanyInformation: { DatabaseNumber: databaseNumber } },
        status: 200,
        headers: {},
        config,
      };
    }
    uploadedFile = config.data.get("file");
    return {
      data: { ok: true },
      status: 200,
      statusText: "OK",
      headers: {},
      config,
    };
  };
  try {
    const unauthorized = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(200000),
    });
    assert.equal(unauthorized.status, 401);
    await unauthorized.arrayBuffer();

    const rpc = async (method, params) =>
      (
        await fetch(url, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        })
      ).json();
    const list = await rpc("tools/list");
    assert.deepEqual(
      list.result.tools.map((tool) => tool.name),
      ["fortnox_get_voucher"],
    );
    for (const name of [
      "fortnox_create_voucher",
      "fortnox_call_api_operation",
    ]) {
      const denied = await rpc("tools/call", {
        name,
        arguments: {
          account: "42",
          operation_id: "ArchiveController_doCreate",
        },
      });
      assert.equal(denied.result.isError, true);
      assert.match(denied.result.content[0].text, /policy denies/i);
    }
    assert.equal(uploadedFile, undefined);
    databaseNumber = "42";

    const fileBytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0xab);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "fortnox_call_api_operation",
          arguments: {
            operation_id: "ArchiveController_doCreate",
            body: {
              file: {
                filename: "large.pdf",
                content_base64: fileBytes.toString("base64"),
              },
            },
          },
        },
      }),
    });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.id, 1);
    assert.equal(result.result.isError, undefined);
    assert.deepEqual(Buffer.from(await uploadedFile.arrayBuffer()), fileBytes);
  } finally {
    axios.defaults.adapter = originalAdapter;
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test(
  "local startup attempts authorization without blocking MCP initialization",
  { timeout: 5000 },
  async () => {
    const startupHome = mkdtempSync(join(tmpdir(), "fortnox-startup-"));
    const environment = {
      ...process.env,
      AUTH_MODE: "local",
      TRANSPORT: "stdio",
      HOME: startupHome,
      USERPROFILE: startupHome,
    };
    delete environment.FORTNOX_CLIENT_ID;
    delete environment.FORTNOX_CLIENT_SECRET;
    delete environment.FORTNOX_ACCOUNT;
    const server = spawn(process.execPath, ["dist/index.js"], {
      env: environment,
    });
    const output = createInterface({ input: server.stdout });
    const errors = createInterface({ input: server.stderr });

    try {
      const response = once(output, "line");
      const authorizationError = once(errors, "line");
      server.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        })}\n`,
      );

      assert.match(
        (await authorizationError)[0],
        /Authorization failed:.*Missing Fortnox credentials/,
      );
      assert.equal(JSON.parse((await response)[0]).id, 1);
    } finally {
      const closed =
        server.exitCode === null && server.signalCode === null
          ? once(server, "close")
          : Promise.resolve();
      server.kill();
      output.close();
      errors.close();
      await closed;
      rmSync(startupHome, { recursive: true, force: true });
    }
  },
);
