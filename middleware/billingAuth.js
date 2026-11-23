// middleware/billingAuth.js — JWT + comp_code. Token origin (`src`) and
// cross-tenant comp_code checks live in middleware/billingGuard.js.
import { extractToken, verifyToken } from "./token.js";
import { sendError } from "./respond.js";

const billingAuth = (req, res, next) => {
  const token = extractToken(req);

  if (!token) {
    return sendError(res, 401, "No token, authorization denied");
  }

  let decoded;
  try {
    decoded = verifyToken(token);
  } catch {
    return sendError(res, 401, "Token is not valid");
  }

  // payload: { user: { comp_code, user_id, user_name, user_type }, src }
  req.user = decoded.user;
  req.comp_code = decoded.user?.comp_code;
  req.tokenSrc = decoded.src;

  if (!req.comp_code) {
    return sendError(res, 401, "Token missing comp_code");
  }

  next();
};

export default billingAuth;
