// config/jwt.js — single source for the JWT secret. No fallback: a missing
// secret is a deployment error, never a reason to sign with a known literal.
import dotenv from "dotenv";

dotenv.config();

export function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || String(secret).trim().length < 16) {
    throw new Error(
      "JWT_SECRET is missing or too short (min 16 chars). Set it in backend/.env — see .env.example."
    );
  }
  return secret;
}
