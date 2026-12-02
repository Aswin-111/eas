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
import { credential, MAX_CREDENTIAL_LENGTH } from "../utils/credential.js";
import { companyForApp, getCompany } from "../services/companyService.js";

const INVALID_CREDENTIALS = "Invalid credentials";
const AMBIGUOUS_LOGIN =
  "This username exists in more than one company. Please contact your admin to fix the user setup.";

// Compared against when no account matches, so "unknown user", "admin name
// with a wrong password" and "wrong password" all run the same number of
// bcrypt compares (no username enumeration by timing).
const DUMMY_HASH = bcrypt.hashSync("ezbiz-no-such-user", 10);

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
  if (user_name.length > MAX_CREDENTIAL_LENGTH || user_password.length > MAX_CREDENTIAL_LENGTH) {
    sendError(res, 400, `user_name and user_password must be at most ${MAX_CREDENTIAL_LENGTH} characters`);
    return null;
  }
  // Optional: lets a client pick the company when user_name exists in several.
  const comp_code = credential(req.body?.comp_code);
  if (comp_code === null || comp_code.length > MAX_CREDENTIAL_LENGTH) {
    sendError(res, 400, "comp_code must be text");
    return null;
  }
  return { user_name, user_password, comp_code: comp_code.trim() };
}

async function passwordMatches(plain, hash) {
  if (typeof hash !== "string" || !hash) return false;
  try {
    return await bcrypt.compare(plain, hash);
  } catch {
    return false;
  }
}

/**
 * All UserMast rows with this user_name (and comp_code, when given) whose
 * password matches, in natural (insertion) order — no sort, like main's
 * findOne({ user_name }).
 */
async function matchingUsers(user_name, user_password, comp_code) {
  const filter = comp_code ? { user_name, comp_code } : { user_name };
  const candidates = await UserMast.find(filter).lean();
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
  const { user_name, user_password, comp_code } = creds;

  try {
    // 1. Admin first (admins are not device-restricted). A failed admin
    //    password falls through to the user check (same name may be a rep).
    //    Exactly one admin-side compare always runs (DUMMY_HASH when there is
    //    no admin), so admin names cannot be told apart by timing.
    const admin = await Admin.findOne({ username: user_name });
    const adminHash = typeof admin?.password === "string" && admin.password ? admin.password : DUMMY_HASH;
    const adminOk = await passwordMatches(user_password, adminHash);
    if (admin && adminHash !== DUMMY_HASH && adminOk) {
      const user = {
        role: "admin",
        admin_id: admin._id,
        username: admin.username,
      };
      return res.json({ token: signToken(user, "admin"), user });
    }

    // 2. Sales user. user_name is not unique across companies, so check the
    //    password against every matching row.
    const matches = await matchingUsers(user_name, user_password, comp_code);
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
    // Additive: modules and print details for billing mode (old APK ignores it).
    const company = companyForApp(await getCompany(user.comp_code));
    return res.json({ token: signToken(user, "app"), user, company });
  } catch (error) {
    return sendServerError(res, error, "Login", "Server error");
  }
};

// /billing-admin-sec — UserMast-only login for the billing software.
// No device whitelist; the token is marked src:"billing".
export const billingAdminLogin = async (req, res) => {
  const creds = readCredentials(req, res);
  if (!creds) return;
  const { user_name, user_password, comp_code } = creds;

  try {
    const matches = await matchingUsers(user_name, user_password, comp_code);
    if (matches.length === 0) {
      return sendError(res, 401, INVALID_CREDENTIALS);
    }
    // Same as main (findOne({ user_name })): several matching rows resolve to
    // the first one in natural order. The VB6 program has no way to choose.
    if (matches.length > 1) {
      const chosen = String(matches[0].comp_code).replace(/[^!-~]/g, "?").slice(0, 64);
      console.warn(`[login] ambiguous user_name resolved to first match comp_code=${chosen}`);
    }

    const user = userPayload(matches[0]);
    return res.json({ token: signToken(user, "billing"), user });
  } catch (error) {
    return sendServerError(res, error, "Billing admin login", "Server error");
  }
};
