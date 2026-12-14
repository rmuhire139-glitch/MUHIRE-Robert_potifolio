const { createHash } = require("node:crypto");
const { isIP } = require("node:net");

const RATE_LIMIT = 5;
const RATE_WINDOW_SECONDS = 15 * 60;
const MAX_REQUEST_BYTES = 16 * 1024;
const TELEGRAM_TIMEOUT_MS = 8000;
const RATE_LIMIT_SCRIPT = [
  "local count = redis.call('INCR', KEYS[1])",
  "if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end",
  "return count"
].join("\n");
const localRateLimits = new Map();

function isPlaceholderConfiguration(value) {
  return /replace-with|your-database\.upstash\.io/i.test(value);
}

function respond(res, status, body, headers = {}) {
  res.statusCode = status;
  for (const [name, value] of Object.entries(headers)) {
    if (typeof res.setHeader === "function") res.setHeader(name, value);
  }
  if (typeof res.status === "function") return res.status(status).json(body);
  if (typeof res.json === "function") return res.json(body);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  return res.end(JSON.stringify(body));
}

function getClientIp(req) {
  const candidates = [
    req.headers["x-real-ip"],
    ...(req.headers["x-forwarded-for"] || "").split(","),
    req.socket && req.socket.remoteAddress
  ];
  return candidates.map((value) => String(value || "").trim()).find((value) => isIP(value)) || "unknown";
}

async function checkDistributedRateLimit(ip) {
  const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
  const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const hasRedisUrl = Boolean(redisUrl && !isPlaceholderConfiguration(redisUrl));
  const hasRedisToken = Boolean(redisToken && !isPlaceholderConfiguration(redisToken));
  if (hasRedisUrl !== hasRedisToken) {
    throw new Error("Rate-limit store configuration is incomplete.");
  }
  if (!hasRedisUrl) {
    if (process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview") {
      throw new Error("A shared rate-limit store is required for hosted deployments.");
    }

    const now = Date.now();
    for (const [key, entry] of localRateLimits) {
      if (entry.expiresAt <= now) localRateLimits.delete(key);
    }
    const entry = localRateLimits.get(ip);
    if (!entry || entry.expiresAt <= now) {
      localRateLimits.set(ip, { count: 1, expiresAt: now + RATE_WINDOW_SECONDS * 1000 });
      return false;
    }
    entry.count += 1;
    return entry.count > RATE_LIMIT;
  }

  const parsedUrl = new URL(redisUrl);
  if (parsedUrl.protocol !== "https:") throw new Error("The rate-limit store must use HTTPS.");
  const digest = createHash("sha256").update(ip).digest("hex");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
  try {
    const response = await fetch(`${redisUrl.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify([["EVAL", RATE_LIMIT_SCRIPT, "1", `portfolio-contact:${digest}`, String(RATE_WINDOW_SECONDS)]]),
      signal: controller.signal
    });
    if (!response.ok) throw new Error("Rate-limit store request failed.");
    const result = await response.json();
    const count = result && result[0] && result[0].result;
    if (!Number.isInteger(count) || count < 1) throw new Error("Rate-limit store returned an invalid response.");
    return count > RATE_LIMIT;
  } finally {
    clearTimeout(timeout);
  }
}

function cleanText(value, maxLength, multiline = false) {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\r\n?/g, "\n");
  if ([...normalized].length > maxLength) return null;
  const withoutControls = multiline
    ? normalized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    : normalized.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ");
  return withoutControls.trim();
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
}

function getRequestBody(req) {
  const body = req.body;
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return null;
    }
  }
  return body;
}

function respondError(res, status, code, message, headers) {
  return respond(res, status, { success: false, code, message }, headers);
}

function formatTelegramMessage(contact) {
  const configuredWebsite = process.env.PORTFOLIO_URL;
  let website = "Not configured";
  if (configuredWebsite) {
    const parsedWebsite = new URL(configuredWebsite);
    if (!["https:", "http:"].includes(parsedWebsite.protocol) || configuredWebsite.length > 500) {
      throw new Error("Portfolio URL configuration is invalid.");
    }
    website = parsedWebsite.href;
  }
  const date = new Date().toISOString();
  return [
    "<b>NEW PORTFOLIO CONTACT</b>",
    "",
    `<b>Name:</b> ${escapeHtml(contact.name)}`,
    `<b>Email:</b> ${escapeHtml(contact.email)}`,
    `<b>Subject:</b> ${escapeHtml(contact.subject)}`,
    "",
    "<b>MESSAGE:</b>",
    escapeHtml(contact.message),
    "",
    "<b>Source:</b> Personal Developer Portfolio",
    `<b>Website:</b> ${escapeHtml(website)}`,
    `<b>Date:</b> ${escapeHtml(date)}`
  ].join("\n");
}

async function sendTelegramMessage(token, chatId, text) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });
    if (!response.ok) return false;
    const result = await response.json();
    return result && result.ok === true;
  } finally {
    clearTimeout(timeout);
  }
}

async function handler(req, res) {
  if (req.method !== "POST") {
    return respondError(res, 405, "method_not_allowed", "Use POST to submit the contact form.", { Allow: "POST" });
  }

  const contentType = (req.headers["content-type"] || "").split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") {
    return respondError(res, 415, "unsupported_media_type", "Submit the contact form as JSON.");
  }
  const contentLength = Number(req.headers["content-length"] || 0);
  if (contentLength > MAX_REQUEST_BYTES) {
    return respondError(res, 413, "request_too_large", "The contact form submission is too large.");
  }

  const body = getRequestBody(req);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return respondError(res, 400, "invalid_request", "Please check your contact details and try again.");
  }
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > MAX_REQUEST_BYTES) {
    return respondError(res, 413, "request_too_large", "The contact form submission is too large.");
  }

  if (typeof body.website === "string" && body.website.trim()) {
    return respondError(res, 400, "invalid_request", "Please check your contact details and try again.");
  }

  const name = cleanText(body.name, 100);
  const email = cleanText(body.email, 254);
  const subject = cleanText(body.subject, 150);
  const message = cleanText(body.message, 3000, true);
  if (!name || !email || !subject || !message || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return respondError(res, 400, "invalid_request", "Please check your contact details and try again.");
  }

  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || !chatId || !/^[1-9]\d{0,19}$/.test(chatId)) {
    return respondError(res, 503, "telegram_not_configured", "The contact service is not configured yet.");
  }

  try {
    if (await checkDistributedRateLimit(getClientIp(req))) {
      return respondError(res, 429, "rate_limited", "Too many contact submissions. Please try again later.");
    }
  } catch {
    console.error("Contact rate limiting is unavailable.");
    return respondError(res, 503, "rate_limit_unavailable", "The contact service is temporarily unavailable.");
  }

  try {
    const delivered = await sendTelegramMessage(token, chatId, formatTelegramMessage({
      name, email, subject, message
    }));
    if (!delivered) {
      console.error("Telegram sendMessage returned an unsuccessful response.");
      return respondError(res, 502, "telegram_delivery_failed", "Telegram could not deliver your message.");
    }
  } catch {
    console.error("Telegram sendMessage request failed.");
    return respondError(res, 502, "telegram_delivery_failed", "Telegram could not deliver your message.");
  }

  return respond(res, 200, { success: true });
}

module.exports = handler;
