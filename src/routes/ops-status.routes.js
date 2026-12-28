import { createHash, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { collectOpsStatus, opsLogLines } from "../lib/ops-status.js";
import { sendSuccess } from "../lib/response.js";

export const opsStatusRouter = Router();

function configuredToken() {
  return String(process.env.OPS_STATUS_TOKEN ?? "").trim();
}

function tokensMatch(provided, expected) {
  const left = createHash("sha256").update(provided).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function presentedToken(req) {
  const header = String(req.get("x-ops-token") ?? "").trim();
  if (header) return header;
  const auth = String(req.get("authorization") ?? "");
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

opsStatusRouter.get("/ops/status", async (req, res, next) => {
  try {
    const expected = configuredToken();
    // No token configured means the endpoint is switched off.
    if (expected.length < 32) {
      return res.status(404).json({
        success: false,
        error: { code: "ROUTE_NOT_FOUND", message: "No API route matches GET /ops/status." },
      });
    }
    const provided = presentedToken(req);
    if (!provided || !tokensMatch(provided, expected)) {
      return res.status(401).json({
        success: false,
        error: { code: "UNAUTHENTICATED", message: "Ops token is missing or incorrect." },
      });
    }
    const data = await collectOpsStatus({ lines: opsLogLines(req.query.lines) });
    return sendSuccess(res, data);
  } catch (error) {
    return next(error);
  }
});
