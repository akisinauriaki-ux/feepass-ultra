import { randomUUID } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { FeePassAgentService, HttpResult } from "./service.js";
import { errorMessage, logJson } from "./utils.js";

const MAX_BODY_BYTES = 64 * 1024; // 64 KiB strict cap
const RATE_WINDOW_MS = 60_000;
const RATE_MAP_MAX_KEYS = 2_000;
const FORBIDDEN_JSON_KEYS = new Set(["__proto__", "constructor", "prototype"]);

class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  public check(
    key: string,
    maxRequests: number,
    nowMs = Date.now(),
  ): { allowed: boolean; retryAfterSec: number; remaining: number; limit: number } {
    const cutoff = nowMs - RATE_WINDOW_MS;
    if (this.hits.size >= RATE_MAP_MAX_KEYS && !this.hits.has(key)) {
      // Evict stale buckets first to keep memory strictly bounded
      for (const [k, timestamps] of this.hits) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length === 0) {
          this.hits.delete(k);
        } else {
          this.hits.set(k, fresh);
        }
        if (this.hits.size < RATE_MAP_MAX_KEYS) break;
      }
      if (this.hits.size >= RATE_MAP_MAX_KEYS) {
        const oldestKey = this.hits.keys().next().value;
        if (oldestKey !== undefined) this.hits.delete(oldestKey);
      }
    }

    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= maxRequests) {
      const oldestInWindow = recent[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldestInWindow + RATE_WINDOW_MS - nowMs) / 1000));
      this.hits.set(key, recent);
      return { allowed: false, retryAfterSec, remaining: 0, limit: maxRequests };
    }
    recent.push(nowMs);
    this.hits.set(key, recent);
    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, maxRequests - recent.length),
      limit: maxRequests,
    };
  }
}

/**
 * Extracts client IP without trusting spoofable leftmost X-Forwarded-For values.
 * Behind `trustProxyHops` trusted reverse proxies (e.g. 1 on Render), reads the proxy-appended
 * entry from the right; when `trustProxyHops === 0`, uses req.socket.remoteAddress directly.
 */
export function extractTrustedClientIp(req: IncomingMessage, trustProxyHops: number): string {
  const hops = Math.max(0, Math.floor(trustProxyHops));
  if (hops > 0) {
    const forwarded = req.headers["x-forwarded-for"];
    const raw = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
    if (typeof raw === "string" && raw.trim()) {
      const parts = raw
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      if (parts.length > 0) {
        const idx = Math.max(0, parts.length - hops);
        return parts[idx]!;
      }
    }
  }
  return req.socket?.remoteAddress ?? "unknown";
}

function setSecurityAndCorsHeaders(res: ServerResponse, requestId: string): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-Pass-Holder, X-Demo-Token, X-Request-Id, Authorization",
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After, X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining",
  );
  // Defense-in-depth HTTP security & caching headers
  res.setHeader("X-Request-Id", requestId);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, requestId: string, result: HttpResult): void {
  setSecurityAndCorsHeaders(res, requestId);
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
  }
  const payload = JSON.stringify(result.body);
  res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}

/**
 * Parses bounded JSON object body while rejecting prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`) [hoffman_web_application_security_2e:templates:8].
 */
async function readSafeJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("REQUEST_BODY_TOO_LARGE");
    }
    chunks.push(buf);
  }
  if (total === 0) return Object.create(null) as Record<string, unknown>;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return Object.create(null) as Record<string, unknown>;

  let foundForbiddenKey = false;
  const parsed = JSON.parse(text, (key, value) => {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      foundForbiddenKey = true;
      return undefined;
    }
    return value;
  }) as unknown;

  if (foundForbiddenKey) {
    throw new Error("FORBIDDEN_OBJECT_KEY");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON_OBJECT");
  }
  const safe = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!FORBIDDEN_JSON_KEYS.has(k)) {
      safe[k] = v;
    }
  }
  return safe;
}

function buildResourceUrl(req: IncomingMessage, publicBaseUrl?: string): string {
  const pathWithQuery = req.url ?? "/";
  if (publicBaseUrl) {
    return `${publicBaseUrl.replace(/\/$/, "")}${pathWithQuery}`;
  }
  const proto = (req.headers["x-forwarded-proto"] as string | undefined)?.split(",")[0]?.trim() || "http";
  const host = req.headers.host || "localhost:8787";
  return `${proto}://${host}${pathWithQuery}`;
}

export interface AgentHttpServerOptions {
  publicBaseUrl?: string;
  rateLimitPassPerMin?: number;
  rateLimitCheatPerMin?: number;
  trustProxyHops?: number;
}

export function createAgentHttpServer(
  service: FeePassAgentService,
  options: AgentHttpServerOptions = {},
): http.Server {
  const rateLimiter = new SlidingWindowRateLimiter();
  const maxPassPerMin = options.rateLimitPassPerMin ?? 30;
  const maxCheatPerMin = options.rateLimitCheatPerMin ?? 5;
  const trustProxyHops = options.trustProxyHops ?? 1;

  const server = http.createServer(async (req, res) => {
    const startMs = Date.now();
    const rawReqId = typeof req.headers["x-request-id"] === "string" ? req.headers["x-request-id"].trim() : "";
    const requestId =
      rawReqId && rawReqId.length <= 64 && /^[a-zA-Z0-9._-]+$/.test(rawReqId) ? rawReqId : randomUUID();

    const method = (req.method ?? "GET").toUpperCase();
    setSecurityAndCorsHeaders(res, requestId);

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let finalStatus = 500;
    let pathname = "/";
    const respond = (result: HttpResult) => {
      finalStatus = result.status;
      sendJson(res, requestId, result);
    };

    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/") {
        const ledger = await service.getLedger();
        respond({
          status: 200,
          body: {
            service: "FeePass Ultra Autonomous x402 Agent",
            version: "1.1.0",
            protocol: "x402 v2 (hedera:testnet exact HBAR)",
            endpoints: [
              "GET /healthz",
              "GET /readyz",
              "GET /v1/quote",
              "PUT /v1/passes/:clientNonce",
              "GET /v1/ledger",
              "POST /v1/demo/simulate-cheat",
              "GET /facilitator/supported",
            ],
            contracts: ledger.body.contracts,
            hcsTopicId: ledger.body.hcsTopicId,
            hcsTopicUrl: ledger.body.hcsTopicUrl,
          },
        });
        return;
      }

      if (method === "GET" && pathname === "/healthz") {
        respond(service.getHealthz());
        return;
      }

      if (method === "GET" && pathname === "/readyz") {
        respond(await service.getReadyz());
        return;
      }

      if (method === "GET" && pathname === "/v1/quote") {
        respond(await service.getQuote());
        return;
      }

      if (method === "GET" && pathname === "/v1/ledger") {
        respond(await service.getLedger());
        return;
      }

      if (method === "GET" && pathname === "/facilitator/supported") {
        respond({ status: 200, body: service.getSupportedFacilitator() });
        return;
      }

      if (method === "POST" && pathname === "/v1/demo/simulate-cheat") {
        const rl = rateLimiter.check(
          `cheat:${extractTrustedClientIp(req, trustProxyHops)}`,
          maxCheatPerMin,
        );
        res.setHeader("X-RateLimit-Limit", String(rl.limit));
        res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
        if (!rl.allowed) {
          respond({
            status: 429,
            headers: { "Retry-After": String(rl.retryAfterSec) },
            body: { error: "Rate limit exceeded on /v1/demo/simulate-cheat", retryAfterSec: rl.retryAfterSec },
          });
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readSafeJsonBody(req);
        } catch (err) {
          respond({ status: 400, body: { error: errorMessage(err) } });
          return;
        }
        const holderA = typeof body.holderA === "string" ? body.holderA : undefined;
        const holderB = typeof body.holderB === "string" ? body.holderB : undefined;
        const demoToken =
          typeof req.headers["x-demo-token"] === "string" ? req.headers["x-demo-token"].trim() : undefined;
        respond(await service.simulateCheat({ holderA, holderB, demoToken }));
        return;
      }

      const passMatch = pathname.match(/^\/v1\/passes\/([^/]+)$/);
      if (passMatch) {
        if (method !== "PUT") {
          respond({
            status: 405,
            headers: { Allow: "PUT, OPTIONS" },
            body: { error: "Use idempotent PUT /v1/passes/:clientNonce" },
          });
          return;
        }

        const rl = rateLimiter.check(
          `pass:${extractTrustedClientIp(req, trustProxyHops)}`,
          maxPassPerMin,
        );
        res.setHeader("X-RateLimit-Limit", String(rl.limit));
        res.setHeader("X-RateLimit-Remaining", String(rl.remaining));
        if (!rl.allowed) {
          respond({
            status: 429,
            headers: { "Retry-After": String(rl.retryAfterSec) },
            body: { error: "Rate limit exceeded on /v1/passes", retryAfterSec: rl.retryAfterSec },
          });
          return;
        }

        let clientNonce: string;
        try {
          clientNonce = decodeURIComponent(passMatch[1]!);
        } catch {
          respond({ status: 400, body: { error: "Malformed URI encoding in clientNonce" } });
          return;
        }

        let body: Record<string, unknown>;
        try {
          body = await readSafeJsonBody(req);
        } catch (err) {
          respond({ status: 400, body: { error: errorMessage(err) } });
          return;
        }

        const holderRaw =
          (typeof body.holder === "string" ? body.holder : undefined) ??
          parsedUrl.searchParams.get("holder") ??
          (typeof req.headers["x-pass-holder"] === "string" ? req.headers["x-pass-holder"] : undefined);

        const paymentSignatureHeader =
          (typeof req.headers["payment-signature"] === "string"
            ? req.headers["payment-signature"]
            : undefined) ??
          (typeof req.headers["x-payment"] === "string" ? req.headers["x-payment"] : undefined);

        const result = await service.handlePutPass({
          clientNonce,
          holderRaw,
          paymentSignatureHeader,
          resourceUrl: buildResourceUrl(req, options.publicBaseUrl),
        });
        respond(result);
        return;
      }

      respond({ status: 404, body: { error: `Route not found: ${method} ${pathname}` } });
    } catch (err) {
      logJson("error", "http_unhandled_error", {
        requestId,
        method,
        path: pathname,
        error: errorMessage(err),
      });
      // Never leak internal RPC URLs or stack traces externally
      respond({ status: 500, body: { error: "Internal server error", requestId } });
    } finally {
      if (pathname !== "/healthz") {
        logJson("info", "http_request", {
          requestId,
          method,
          path: pathname,
          status: finalStatus,
          durationMs: Date.now() - startMs,
        });
      }
    }
  });

  // Slowloris & connection-exhaustion protection
  server.headersTimeout = 10_000;
  server.requestTimeout = 35_000;
  server.keepAliveTimeout = 65_000;

  return server;
}
