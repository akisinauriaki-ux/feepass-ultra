import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { FeePassAgentService, HttpResult } from "./service.js";
import { errorMessage } from "./utils.js";

const MAX_BODY_BYTES = 64 * 1024; // 64 KiB strict cap

function setCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-Pass-Holder, Authorization",
  );
  res.setHeader(
    "Access-Control-Expose-Headers",
    "PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After",
  );
}

function sendJson(res: ServerResponse, result: HttpResult): void {
  setCorsHeaders(res);
  if (result.headers) {
    for (const [k, v] of Object.entries(result.headers)) {
      res.setHeader(k, v);
    }
  }
  const payload = JSON.stringify(result.body);
  res.writeHead(result.status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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
  if (total === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("INVALID_JSON_OBJECT");
  }
  return parsed as Record<string, unknown>;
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

export function createAgentHttpServer(
  service: FeePassAgentService,
  options: { publicBaseUrl?: string } = {},
): http.Server {
  return http.createServer(async (req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    setCorsHeaders(res);

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const parsedUrl = new URL(req.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;

      if (method === "GET" && pathname === "/") {
        const ledger = await service.getLedger();
        sendJson(res, {
          status: 200,
          body: {
            service: "FeePass Ultra Autonomous x402 Agent",
            version: "1.0.0",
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
        sendJson(res, service.getHealthz());
        return;
      }

      if (method === "GET" && pathname === "/readyz") {
        sendJson(res, await service.getReadyz());
        return;
      }

      if (method === "GET" && pathname === "/v1/quote") {
        sendJson(res, await service.getQuote());
        return;
      }

      if (method === "GET" && pathname === "/v1/ledger") {
        sendJson(res, await service.getLedger());
        return;
      }

      if (method === "GET" && pathname === "/facilitator/supported") {
        sendJson(res, { status: 200, body: service.getSupportedFacilitator() });
        return;
      }

      if (method === "POST" && pathname === "/v1/demo/simulate-cheat") {
        let body: Record<string, unknown> = {};
        try {
          body = await readJsonBody(req);
        } catch {
          body = {};
        }
        const holderA = typeof body.holderA === "string" ? body.holderA : undefined;
        const holderB = typeof body.holderB === "string" ? body.holderB : undefined;
        sendJson(res, await service.simulateCheat({ holderA, holderB }));
        return;
      }

      const passMatch = pathname.match(/^\/v1\/passes\/([^/]+)$/);
      if (passMatch) {
        if (method !== "PUT") {
          sendJson(res, {
            status: 405,
            headers: { Allow: "PUT, OPTIONS" },
            body: { error: "Use idempotent PUT /v1/passes/:clientNonce" },
          });
          return;
        }
        const clientNonce = decodeURIComponent(passMatch[1]!);
        let body: Record<string, unknown> = {};
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, { status: 400, body: { error: errorMessage(err) } });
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
        sendJson(res, result);
        return;
      }

      sendJson(res, { status: 404, body: { error: `Route not found: ${method} ${pathname}` } });
    } catch (err) {
      sendJson(res, {
        status: 500,
        body: { error: "Internal server error", detail: errorMessage(err) },
      });
    }
  });
}
