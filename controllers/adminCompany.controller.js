// Whitelist Admin: company modules (orders / bills). adminAuth only.
import { sendError, sendServerError } from "../middleware/respond.js";
import { HttpError } from "../services/orderService.js";
import { getCompanyModules, listCompanyModules, parseCompCode, setCompanyModules } from "../services/adminCompanyService.js";
import { searchParam } from "./cust.controller.js";

const handle = (res, where, err) => {
  if (err instanceof HttpError) return sendError(res, err.status, err.message, err.extra);
  return sendServerError(res, err, where);
};

export async function listModules(req, res) {
  try {
    return res.status(200).json(await listCompanyModules(searchParam(req.query.search)));
  } catch (err) {
    return handle(res, "listModules", err);
  }
}

export async function getModules(req, res) {
  try {
    return res.status(200).json({ data: await getCompanyModules(parseCompCode(req.params.comp_code)) });
  } catch (err) {
    return handle(res, "getModules", err);
  }
}

export async function putModules(req, res) {
  try {
    const comp_code = parseCompCode(req.params.comp_code);
    const { row, warnings } = await setCompanyModules(comp_code, req.body, req.admin?.username);
    return res.status(200).json({ message: "Saved", data: row, warnings });
  } catch (err) {
    return handle(res, "putModules", err);
  }
}
