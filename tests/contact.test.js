const test = require("node:test");
const assert = require("node:assert/strict");
const handler = require("../api/contact");

const originalFetch = global.fetch;
const originalEnvironment = {
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
  PORTFOLIO_URL: process.env.PORTFOLIO_URL,
  UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
  UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  VERCEL_ENV: process.env.VERCEL_ENV
};

function makeRequest(body, ip = "198.51.100.10") {
  const serialized = JSON.stringify(body);
  return {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(serialized)),
      "x-real-ip": ip
    },
    body
  };
}

function makeResponse() {
  return {
    headers: {},
    statusCode: 200,
    setHeader(name, value) { this.headers[name] = value; },
    status(status) { this.statusCode = status; return this; },
    json(body) { this.body = body; return this; }
  };
}

async function callApi(body, ip) {
  const response = makeResponse();
  await handler(makeRequest(body, ip), response);
  return response;
}

test.beforeEach(() => {
  process.env.TELEGRAM_BOT_TOKEN = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  process.env.TELEGRAM_CHAT_ID = "123456789";
  process.env.PORTFOLIO_URL = "https://portfolio.example";
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  delete process.env.VERCEL_ENV;
});

test.afterEach(() => {
  global.fetch = originalFetch;
  for (const [name, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("valid contact is escaped and only succeeds after Telegram confirms delivery", async () => {
  let telegramRequest;
  global.fetch = async (url, options) => {
    telegramRequest = { url, options };
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };

  const response = await callApi({
    name: 'Ada <script>alert("x")</script>',
    email: "ada@example.com",
    subject: "Project <inquiry>",
    message: "Please review <b>this</b> & let me know."
  }, "198.51.100.11");

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { success: true });
  assert.match(telegramRequest.url, /\/bot123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz\/sendMessage$/);
  assert.equal(telegramRequest.options.method, "POST");
  const payload = JSON.parse(telegramRequest.options.body);
  assert.equal(payload.chat_id, "123456789");
  assert.equal(payload.parse_mode, "HTML");
  assert.match(payload.text, /Ada &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.match(payload.text, /Please review &lt;b&gt;this&lt;\/b&gt; &amp; let me know\./);
  assert.match(payload.text, /<b>Subject:<\/b> Project &lt;inquiry&gt;/);
  assert.match(payload.text, /https:\/\/portfolio\.example/);
});

test("invalid fields and honeypot submissions never call Telegram", async () => {
  let calls = 0;
  global.fetch = async () => { calls += 1; throw new Error("Unexpected request"); };

  const invalidEmail = await callApi({
    name: "Ada",
    email: "not-an-email",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.12");
  const emptyName = await callApi({
    name: "   ",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.17");
  const filledHoneypot = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message",
    website: "spam"
  }, "198.51.100.13");
  const oversized = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "x".repeat(3001)
  }, "198.51.100.14");

  assert.equal(invalidEmail.statusCode, 400);
  assert.equal(invalidEmail.body.code, "invalid_request");
  assert.equal(emptyName.statusCode, 400);
  assert.equal(filledHoneypot.statusCode, 400);
  assert.equal(oversized.statusCode, 400);
  assert.equal(calls, 0);
});

test("Telegram API rejection does not report delivery success", async () => {
  global.fetch = async () => ({ ok: true, json: async () => ({ ok: false, error_code: 400 }) });

  const response = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.15");

  assert.equal(response.statusCode, 502);
  assert.equal(response.body.success, false);
  assert.equal(response.body.code, "telegram_delivery_failed");
});

test("Telegram network failures return a generic delivery failure", async () => {
  global.fetch = async () => { throw new Error("Sensitive transport detail"); };
  const response = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.18");

  assert.equal(response.statusCode, 502);
  assert.equal(response.body.success, false);
  assert.equal(response.body.code, "telegram_delivery_failed");
});

test("missing or placeholder Telegram credentials fail safely without a Telegram request", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "replace-with-your-botfather-token";
  let calls = 0;
  global.fetch = async () => { calls += 1; throw new Error("Unexpected request"); };

  const response = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.20");

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.code, "telegram_not_configured");
  assert.equal(calls, 0);
});

test("placeholder Upstash values use the local rate limiter during development", async () => {
  process.env.UPSTASH_REDIS_REST_URL = "https://your-database.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "replace-with-your-upstash-rest-token";
  const calls = [];
  global.fetch = async (url) => {
    calls.push(url);
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const response = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.21");

  assert.equal(response.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\/sendMessage$/);
});

test("sixth submission in the local rate window is rejected", async () => {
  global.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
  const statuses = [];
  for (let index = 0; index < 6; index += 1) {
    const response = await callApi({
      name: "Ada",
      email: "ada@example.com",
      subject: "Hello",
      message: "Message"
    }, "198.51.100.16");
    statuses.push(response.statusCode);
  }

  assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
});

test("hosted requests fail closed without a shared rate-limit store", async () => {
  process.env.VERCEL_ENV = "production";
  let telegramCalls = 0;
  global.fetch = async () => { telegramCalls += 1; return { ok: true, json: async () => ({ ok: true }) }; };
  const response = await callApi({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  }, "198.51.100.19");

  assert.equal(response.statusCode, 503);
  assert.equal(response.body.success, false);
  assert.equal(response.body.code, "rate_limit_unavailable");
  assert.equal(telegramCalls, 0);
});

test("oversized request bodies and non-POST methods are rejected", async () => {
  const oversizedRequest = makeRequest({
    name: "Ada",
    email: "ada@example.com",
    subject: "Hello",
    message: "Message"
  });
  oversizedRequest.headers["content-length"] = "20000";
  const oversizedResponse = makeResponse();
  await handler(oversizedRequest, oversizedResponse);

  const methodResponse = makeResponse();
  await handler({ method: "GET", headers: {} }, methodResponse);

  assert.equal(oversizedResponse.statusCode, 413);
  assert.equal(methodResponse.statusCode, 405);
  assert.equal(methodResponse.headers.Allow, "POST");
});
