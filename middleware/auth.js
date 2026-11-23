// middleware/auth.js
//
// Unlike a fully stateless JWT, this middleware performs one lightweight
// DB check per request: does (comp_code, mac_address) still exist in the
// whitelist? This is what makes admin deletion take effect immediately,
// rather than waiting out the JWT's 7-day expiry.
//
// The client must send its device's mac_address on every authenticated
// request (not just at login) via the `x-mac-address` header.
import WhitelistedDevice from "../models/WhitelistedDevice.js";
import { extractToken, verifyToken } from "./token.js";
import { sendError, sendServerError } from "./respond.js";

const auth = async (req, res, next) => {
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

  req.user = decoded.user;
  req.comp_code = decoded.user?.comp_code;
  req.tokenSrc = decoded.src;

  if (!req.comp_code) {
    return sendError(res, 401, "Token missing comp_code");
  }

  const macAddress = req.header("x-mac-address");

  if (!macAddress) {
    return sendError(res, 401, "Device identifier missing, please log in again");
  }

  let stillWhitelisted;
  try {
    stillWhitelisted = await WhitelistedDevice.findOne({
      comp_code: String(req.comp_code),
      mac_address: String(macAddress).trim(),
    }).lean();
  } catch (err) {
    return sendServerError(res, err, "auth middleware");
  }

  if (!stillWhitelisted) {
    return sendError(res, 401, "This device's access has been revoked. Please contact your admin.");
  }

  req.mac_address = macAddress;
  next();
};

export default auth;
