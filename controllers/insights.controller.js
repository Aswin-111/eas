// GET /insights (app only, docs/INSIGHTS.md).
import { sendError, sendServerError } from "../middleware/respond.js";
import { HttpError } from "../services/orderService.js";
import { getInsights } from "../services/insightsService.js";

export async function getInsightsReport(req, res) {
  try {
    const comp_code = String(req.comp_code || "").trim();
    const user_code = String(req.user?.user_id || "").trim();
    if (!comp_code || !user_code) return sendError(res, 401, "Invalid token context");
    const data = await getInsights({ comp_code, user_code, modules: req.company?.modules || ["O"], query: req.query });
    return res.status(200).json(data);
  } catch (err) {
    if (err instanceof HttpError) return sendError(res, err.status, err.message, err.extra);
    return sendServerError(res, err, "getInsights");
  }
}
