// utils/credential.js — one normalisation for login credentials, shared by
// the login controller and the failed-login limiter (so both see the same
// user_name for the same request).

/**
 * Credentials must be scalars. Objects/arrays (e.g. {"$ne":null}) are rejected
 * so they can never reach a Mongo query. Numbers/booleans become strings.
 * Returns "" for missing values and null when invalid.
 */
export function credential(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

/** Longest user_name / user_password accepted by /login and /billing-admin-sec. */
export const MAX_CREDENTIAL_LENGTH = 200;
