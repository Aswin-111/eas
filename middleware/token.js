// middleware/token.js — shared bearer-token extraction and verification.
import jwt from "jsonwebtoken";
import { getJwtSecret } from "../config/jwt.js";

export function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    return authHeader.split(" ")[1] || null;
  }
  return req.header("x-auth-token") || null;
}

/** Throws on a bad/expired token. HS256 only. */
export function verifyToken(token) {
  return jwt.verify(token, getJwtSecret(), { algorithms: ["HS256"] });
}

/** Signs a 7-day token. `src` is a top-level claim: "app" | "billing" | "admin". */
export function signToken(user, src) {
  return jwt.sign({ user, src }, getJwtSecret(), { algorithm: "HS256", expiresIn: "7d" });
}
