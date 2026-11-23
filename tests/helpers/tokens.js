import jwt from "jsonwebtoken";

const secret = () => process.env.JWT_SECRET;

export function userToken({ comp_code = "C001", user_id = "U1", user_name = "rep1", user_type = "S", src = "app", secret: s, expiresIn = "7d" } = {}) {
  const payload = { user: { role: "user", comp_code, user_id, user_name, user_type } };
  if (src) payload.src = src;
  return jwt.sign(payload, s || secret(), { expiresIn });
}

export function billingToken(opts = {}) {
  return userToken({ src: "billing", ...opts });
}

export function adminToken({ admin_id = "A1", username = "admin", src = "admin", secret: s, expiresIn = "7d" } = {}) {
  const payload = { user: { role: "admin", admin_id, username } };
  if (src) payload.src = src;
  return jwt.sign(payload, s || secret(), { expiresIn });
}

export function expiredUserToken(opts = {}) {
  return userToken({ ...opts, expiresIn: -10 });
}
