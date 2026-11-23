// middleware/loginLimiter.js — failed-login limiter for /login and
// /billing-admin-sec (the only rate limit in the API).
//
// Counts FAILED attempts (HTTP 401 responses) per client IP + a SHA-256 hash
// of the lowercased user_name (normalised exactly like the login controller,
// so 1234 and "1234" share a key) in a fixed window. The raw name is never
// stored. At most MAX_KEYS live keys are kept; when full, the oldest entries
// are evicted, so memory stays bounded whatever the request sends. Successful logins are never counted and clear
// the key. Limits are read from env at request time:
//   LOGIN_FAIL_LIMIT       (default 30 failures)
//   LOGIN_FAIL_WINDOW_MIN  (default 15 minutes)
// In-memory store: fine for a single API process; per-process when scaled out.
import { createHash } from "crypto";
import { sendError } from "./respond.js";
import { credential } from "../utils/credential.js";

export const TOO_MANY_FAILED_LOGINS =
  "Too many failed login attempts. Please wait a few minutes and try again.";

export const MAX_KEYS = 50000;

function positiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function limiterKey(req) {
  const raw = credential(req.body?.user_name);
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 32);
  return `${req.ip || "?"}|${hash}`;
}

export function createLoginLimiter({ now = Date.now, store = new Map(), maxKeys = MAX_KEYS } = {}) {
  let clock = now;
  // key -> { count, resetAt }. Map iteration order is insertion order, and a
  // key is re-inserted whenever its window restarts, so the first entries are
  // always the oldest.
  const cap = Math.max(1, Math.floor(maxKeys));

  function makeRoom(t) {
    for (const [k, v] of store) {
      if (store.size < cap) return;
      if (v.resetAt <= t) store.delete(k);
      else break;
    }
    for (const k of store.keys()) {
      if (store.size < cap) return;
      store.delete(k); // still full of live keys: evict the oldest
    }
  }

  function middleware(req, res, next) {
    const limit = positiveNumber(process.env.LOGIN_FAIL_LIMIT, 30);
    const windowMs = positiveNumber(process.env.LOGIN_FAIL_WINDOW_MIN, 15) * 60 * 1000;
    const key = limiterKey(req);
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
          store.delete(key);
          if (store.size >= cap) makeRoom(tf);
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
