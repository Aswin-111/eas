// middleware/billingGuard.js — token-origin and tenant checks.
//
// Mounted after `auth` (expected src "app") and after `billingAuth`
// (expected src "billing"). It flags:
//   - a token whose top-level `src` claim is not the one this route expects
//     (an app token on a billing route, a billing token on an app route, ...);
//   - a token with no `src` at all (issued before this check was deployed);
//   - any comp_code in the query, body, body array elements (sync uploads) or
//     body item lists that differs from the token's comp_code.
//
// BILLING_GUARD=log (default): the request proceeds and ONE line is logged.
// BILLING_GUARD=enforce: the request is rejected with 403.
// The mode is read per request so it can be flipped without code changes.
import { sendError } from "./respond.js";

export const GUARD_FORBIDDEN_MESSAGE =
  "Access denied: this login is not allowed to use this endpoint for that company.";

export function getGuardMode() {
  return String(process.env.BILLING_GUARD || "log").trim().toLowerCase() === "enforce"
    ? "enforce"
    : "log";
}

// Keep log lines single-line and bounded (values may come from the request).
function clean(value) {
  return String(value).replace(/[^\x21-\x7e]/g, "?").slice(0, 64) || "-";
}

// Pushed for any value that is not a scalar comp_code (operator objects,
// arrays nested too deep). It never equals a real comp_code, so it always
// counts as a mismatch. Request objects are never stringified.
export const NON_SCALAR_COMP = "[object]";
const MAX_COMP_DEPTH = 4;

function pushComp(out, value, depth = 0) {
  if (value === undefined || value === null || value === "") return;
  if (Array.isArray(value)) {
    if (depth >= MAX_COMP_DEPTH) {
      out.push(NON_SCALAR_COMP);
      return;
    }
    for (const v of value) pushComp(out, v, depth + 1);
    return;
  }
  if (typeof value === "object") {
    out.push(NON_SCALAR_COMP);
    return;
  }
  out.push(String(value).trim());
}

const ITEM_LIST_KEYS = ["items", "order_details"];

/** Every comp_code the request names, de-duplicated. */
export function collectRequestedComps(req) {
  const out = [];
  pushComp(out, req.query?.comp_code);

  const body = req.body;
  const pushFromElements = (list) => {
    for (const el of list) {
      if (el && typeof el === "object" && !Array.isArray(el)) pushComp(out, el.comp_code);
    }
  };

  if (Array.isArray(body)) {
    pushFromElements(body);
  } else if (body && typeof body === "object") {
    pushComp(out, body.comp_code);
    for (const key of ITEM_LIST_KEYS) {
      if (Array.isArray(body[key])) pushFromElements(body[key]);
    }
  }
  return [...new Set(out)];
}

function logLine(req, requested) {
  const route = `${req.method} ${req.path}`;
  const src = req.tokenSrc === undefined ? "none" : clean(req.tokenSrc);
  const requestedStr = requested.length ? requested.map(clean).join(",") : "-";
  console.warn(
    `[billing-guard] ${route} src=${src} token_comp=${clean(req.comp_code ?? "-")} ` +
      `requested_comp=${requestedStr} user=${clean(req.user?.user_id ?? "-")}`
  );
}

/**
 * Tenant check for values a handler discovers itself (e.g. a sync batch's
 * comp_codes). Returns true when the request may proceed. In log mode it
 * logs and returns true; in enforce mode it returns false (the caller decides
 * the response, e.g. 404 to avoid confirming that a batch exists).
 */
export function compAccessAllowed(req, allowedComps) {
  const tokenComp = String(req.comp_code ?? "").trim();
  const list = (allowedComps || []).map((c) => String(c).trim());
  if (tokenComp && list.includes(tokenComp)) return true;
  logLine(req, list);
  return getGuardMode() === "log";
}

export function billingGuard(expectedSrc) {
  return function billingGuardMiddleware(req, res, next) {
    const tokenComp = String(req.comp_code ?? "").trim();
    let requested;
    try {
      requested = collectRequestedComps(req);
    } catch {
      requested = [NON_SCALAR_COMP]; // never a 500 from a crafted body
    }

    const srcProblem = req.tokenSrc !== expectedSrc;
    const missingSrc = req.tokenSrc === undefined || req.tokenSrc === null;
    const compProblem = requested.some((c) => c !== tokenComp);

    if (!srcProblem && !compProblem) return next();

    logLine(req, requested);

    if (getGuardMode() === "enforce") {
      return sendError(
        res,
        403,
        missingSrc
          ? "Your login has expired. Please log in again."
          : GUARD_FORBIDDEN_MESSAGE
      );
    }
    return next();
  };
}

export const appGuard = billingGuard("app");
export const billingRouteGuard = billingGuard("billing");

export default billingGuard;
