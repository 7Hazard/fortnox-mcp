import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import axios from "axios";
import { initializeTokenProvider } from "../dist/auth/index.js";
import {
  RATE_LIMIT_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "../dist/constants.js";
import { fortnoxRequest, handleApiError } from "../dist/services/api.js";
import { runWithContext } from "../dist/auth/context.js";
import { buildErrorResponse } from "../dist/services/formatters.js";

initializeTokenProvider({
  async getAccessToken() {
    return "fake-token";
  },
});

function mockAdapter(context, adapter) {
  const original = axios.defaults.adapter;
  axios.defaults.adapter = adapter;
  context.after(() => {
    axios.defaults.adapter = original;
  });
}

function response(config, status = 200, headers = {}) {
  return { data: { ok: true }, status, headers, config };
}

function requestError(config, status, headers) {
  return new axios.AxiosError(
    "Mock failure",
    undefined,
    config,
    undefined,
    response(config, status, headers),
  );
}

test("concurrent requests acquire separate slots across rate windows", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  let attempts = 0;
  mockAdapter(context, async (config) => {
    attempts++;
    return response(config);
  });
  const requests = Array.from({ length: RATE_LIMIT_REQUESTS * 2 + 1 }, () =>
    fortnoxRequest("/3/vouchers"),
  );
  await setImmediate();
  assert.equal(attempts, RATE_LIMIT_REQUESTS);
  context.mock.timers.tick(RATE_LIMIT_WINDOW_MS + 50);
  await setImmediate();
  assert.equal(attempts, RATE_LIMIT_REQUESTS * 2);
  context.mock.timers.tick(RATE_LIMIT_WINDOW_MS + 50);
  await Promise.all(requests);
  assert.equal(attempts, requests.length);
});

test("429 reads respect Retry-After and stop after two retries; writes never retry", async (context) => {
  context.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 60000 });
  const attempts = [];
  mockAdapter(context, async (config) => {
    attempts.push(config.method);
    throw requestError(config, config.url.endsWith("/unknown") ? 503 : 429, {
      "Retry-After": "2",
    });
  });
  const read = assert.rejects(
    fortnoxRequest("/3/vouchers"),
    /Rate limit exceeded/,
  );
  await setImmediate();
  context.mock.timers.tick(1999);
  await setImmediate();
  assert.deepEqual(attempts, ["get"]);
  context.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(attempts, ["get", "get"]);
  context.mock.timers.tick(2000);
  await read;
  await assert.rejects(fortnoxRequest("/3/vouchers", "POST", {}), {
    code: "RATE_LIMITED",
    httpStatus: 429,
  });
  await assert.rejects(fortnoxRequest("/unknown", "POST", {}), {
    code: "WRITE_OUTCOME_UNKNOWN",
    httpStatus: 503,
  });
  assert.deepEqual(attempts, ["get", "get", "get", "post", "post"]);
});

test("tool errors preserve text, account, and explicit upstream codes", () => {
  const upstreamError = new axios.AxiosError(
    "Mock failure",
    undefined,
    undefined,
    undefined,
    {
      status: 400,
      data: { ErrorInformation: { code: "period_locked" } },
    },
  );
  const error = runWithContext({ account: "desati" }, () =>
    handleApiError(upstreamError),
  );
  const result = buildErrorResponse(error);
  assert.equal(result.isError, true);
  assert.deepEqual(result.structuredContent.error, {
    code: "PERIOD_LOCKED",
    message: result.content[0].text,
    account: "desati",
    recommended_action:
      "Check the locked period in Fortnox before changing the posting date.",
    http_status: 400,
    fortnox_code: "period_locked",
  });
  assert.equal(handleApiError(requestError({}, 403)).code, "PERMISSION_DENIED");
});
