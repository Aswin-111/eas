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
