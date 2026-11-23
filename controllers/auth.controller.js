// controllers/auth.controller.js
//
// Response bodies on success are unchanged: `{ token, user }` with the same
// `user` keys as before. Tokens now carry a top-level `src` claim:
//   "app"     — /login, sales user (device-whitelisted)
//   "billing" — /billing-admin-sec (VB6 billing software)
//   "admin"   — /login, Admin collection
import bcrypt from "bcryptjs";
import UserMast from "../models/UserMast.js";
import Admin from "../models/Admin.js";
import WhitelistedDevice from "../models/WhitelistedDevice.js";
import { signToken } from "../middleware/token.js";
import { sendError, sendServerError } from "../middleware/respond.js";

const INVALID_CREDENTIALS = "Invalid credentials";
const AMBIGUOUS_LOGIN =
  "This username exists in more than one company. Please contact your admin to fix the user setup.";

// Compared against when no account matches, so "unknown user" and
// "wrong password" take similar time (no username enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync("ezbiz-no-such-user", 10);

/**
 * Credentials must be scalars. Objects/arrays (e.g. {"$ne":null}) are rejected
 * so they can never reach a Mongo query. Returns null when invalid.
 */
function credential(value) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function readCredentials(req, res) {
  const user_name = credential(req.body?.user_name);
  const user_password = credential(req.body?.user_password);
  if (user_name === null || user_password === null) {
    sendError(res, 400, "user_name and user_password must be text");
    return null;
  }
  if (!user_name.trim() || !user_password) {
    sendError(res, 400, "user_name and user_password are required");
    return null;
  }
  return { user_name, user_password };
}

async function passwordMatches(plain, hash) {
  if (typeof hash !== "string" || !hash) return false;
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    return false;
  }
}

/** All UserMast rows with this user_name whose password matches. */
async function matchingUsers(user_name, user_password) {
  const candidates = await UserMast.find({ user_name }).lean();
  if (candidates.length === 0) {
    await passwordMatches(user_password, DUMMY_HASH);
    return [];
  }
  const results = await Promise.all(
    candidates.map((u) => passwordMatches(user_password, u.user_password))
  );
  return candidates.filter((_, i) => results[i]);
}

function userPayload(user) {
  return {
    role: "user",
    comp_code: user.comp_code,
    user_id: user.user_id,
    user_name: user.user_name,
    user_type: user.user_type,
  };
}

export const login = async (req, res) => {
  const creds = readCredentials(req, res);
  if (!creds) return;
  const { user_name, user_password } = creds;

  try {
    // 1. Admin first (admins are not device-restricted). A failed admin
    //    password falls through to the user check (same name may be a rep).
    const admin = await Admin.findOne({ username: user_name });
    if (admin && (await passwordMatches(user_password, admin.password))) {
      const user = {
        role: "admin",
        admin_id: admin._id,
        username: admin.username,
      };
      return res.json({ token: signToken(user, "admin"), user });
    }

    // 2. Sales user. user_name is not unique across companies, so check the
    //    password against every matching row.
    const matches = await matchingUsers(user_name, user_password);
    if (matches.length === 0) {
      return sendError(res, 401, INVALID_CREDENTIALS);
    }

    // 3. Device whitelist (per company).
    const macAddress = String(credential(req.body?.mac_address) ?? "").trim();
    if (!macAddress) {
      return sendError(res, 400, "mac_address is required");
    }

    const comps = [...new Set(matches.map((u) => String(u.comp_code)))];
    const devices = await WhitelistedDevice.find({
      comp_code: { $in: comps },
      mac_address: macAddress,
    }).lean();
    const approvedComps = new Set(devices.map((d) => String(d.comp_code)));
    const allowed = matches.filter((u) => approvedComps.has(String(u.comp_code)));

    if (allowed.length === 0) {
      return sendError(
        res,
        403,
        "This device is not approved. Please ask your admin to approve this login.",
        { mac_address: macAddress }
      );
    }
    if (allowed.length > 1) {
      return sendError(res, 409, AMBIGUOUS_LOGIN);
    }

    const user = userPayload(allowed[0]);
    return res.json({ token: signToken(user, "app"), user });
  } catch (error) {
    return sendServerError(res, error, "Login", "Server error");
  }
};

// /billing-admin-sec — UserMast-only login for the billing software.
// No device whitelist; the token is marked src:"billing".
export const billingAdminLogin = async (req, res) => {
  const creds = readCredentials(req, res);
  if (!creds) return;
  const { user_name, user_password } = creds;

  try {
    const matches = await matchingUsers(user_name, user_password);
    if (matches.length === 0) {
      return sendError(res, 401, INVALID_CREDENTIALS);
    }
    if (matches.length > 1) {
      return sendError(res, 409, AMBIGUOUS_LOGIN);
    }

    const user = userPayload(matches[0]);
    return res.json({ token: signToken(user, "billing"), user });
  } catch (error) {
    return sendServerError(res, error, "Billing admin login", "Server error");
  }
};
