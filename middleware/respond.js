// middleware/respond.js — uniform error bodies.
// Every error carries BOTH `msg` (what the middlewares historically sent) and
// `message` (what the controllers and the admin app read). Stacks are never
// returned. In production a 500 gets a generic message; details stay in logs.

export function sendError(res, status, message, extra = {}) {
  return res.status(status).json({ msg: message, message, ...extra });
}

const isProduction = () => process.env.NODE_ENV === "production";

/**
 * Log the error server-side and send a safe 5xx body.
 * Outside production the old `error: <message>` field is kept for debugging.
 * An error carrying `status` 503 (e.g. QueueUnavailableError) keeps its status
 * and its user-facing message.
 */
export function sendServerError(res, err, context, message = "Internal server error") {
  console.error(`${context} error:`, err);
  if (err && Number(err.status) === 503) {
    return sendError(res, 503, err.message || "Service temporarily unavailable");
  }
  const extra = !isProduction() && err?.message ? { error: err.message } : {};
  return sendError(res, 500, message, extra);
}
