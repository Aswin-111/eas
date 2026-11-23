// middleware/loginLimiter.js — failed-login limiter for /login and
// /billing-admin-sec (the only rate limit in the API).
//
// Counts FAILED attempts (HTTP 401 responses) per client IP + lowercased
// user_name in a fixed window. Successful logins are never counted and clear
// the key. Limits are read from env at request time:
//   LOGIN_FAIL_LIMIT       (default 30 failures)
//   LOGIN_FAIL_WINDOW_MIN  (default 15 minutes)
// In-memory store: fine for a single API process; per-process when scaled out.
import { sendError } from "./respond.js";

export const TOO_MANY_FAILED_LOGINS =
  "Too many failed login attempts. Please wait a few minutes and try again.";

const MAX_KEYS = 50000;

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function keyFor(req) {
  const name = typeof req.body?.user_name === "string" ? req.body.user_name.trim().toLowerCase() : "";
  return `${req.ip || "?"}|${name}`;
}

export function createLoginLimiter({ now = Date.now } = {}) {
  let clock = now;
  const store = new Map(); // key -> { count, resetAt }

  function sweep(t) {
    for (const [k, v] of store) if (v.resetAt <= t) store.delete(k);
  }

  function middleware(req, res, next) {
    const limit = positiveNumber(process.env.LOGIN_FAIL_LIMIT, 30);
    const windowMs = positiveNumber(process.env.LOGIN_FAIL_WINDOW_MIN, 15) * 60 * 1000;
    const key = keyFor(req);
    const t = clock();

    const entry = store.get(key);
    if (entry && entry.resetAt <= t) store.delete(key);
    const live = store.get(key);

    if (live && live.count >= limit) {
      res.set("Retry-After", String(Math.max(1, Math.ceil((live.resetAt - t) / 1000))));
      return sendError(res, 429, TOO_MANY_FAILED_LOGINS);
    }

    // Record synchronously when the response is ended (before bytes reach the
    // client), so a client's next attempt always sees this one counted.
    const originalEnd = res.end;
    res.end = function endWithAccounting(...args) {
      res.end = originalEnd;
      record();
      return originalEnd.apply(this, args);
    };

    function record() {
      const tf = clock();
      if (res.statusCode === 401) {
        const cur = store.get(key);
        if (!cur || cur.resetAt <= tf) {
          if (store.size >= MAX_KEYS) sweep(tf);
          store.set(key, { count: 1, resetAt: tf + windowMs });
        } else {
          cur.count += 1;
        }
      } else if (res.statusCode >= 200 && res.statusCode < 300) {
        store.delete(key);
      }
    }

    return next();
  }

  middleware.setClock = (fn) => {
    clock = typeof fn === "function" ? fn : now;
  };
  middleware.reset = () => store.clear();
  return middleware;
}

// Shared instance used by routes/index.js.
export const loginLimiter = createLoginLimiter();

export default loginLimiter;
