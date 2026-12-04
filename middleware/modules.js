// Module enforcement (billing_mode_spec.md): order routes need "O", bill
// routes need "B". A company without settings has ["O"] (today's behaviour).
import { getCompany } from "../services/companyService.js";
import { sendError, sendServerError } from "./respond.js";

const MESSAGES = {
  O: "Orders are not enabled for this company",
  B: "Billing is not enabled for this company",
};

export const requireModule = (module) => async (req, res, next) => {
  try {
    const company = await getCompany(req.comp_code);
    req.company = company;
    if (!company.modules.includes(module)) return sendError(res, 403, MESSAGES[module]);
    return next();
  } catch (err) {
    return sendServerError(res, err, "requireModule");
  }
};

/**
 * Like requireModule but passes when the company has any of `modules`
 * (GET /insights: orders and/or bills; each part counts only with its module).
 */
export const requireAnyModule = (...modules) => async (req, res, next) => {
  try {
    const company = await getCompany(req.comp_code);
    req.company = company;
    if (!modules.some((m) => company.modules.includes(m))) return sendError(res, 403, MESSAGES[modules[0]]);
    return next();
  } catch (err) {
    return sendServerError(res, err, "requireAnyModule");
  }
};
