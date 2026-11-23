import { extractToken, verifyToken } from "./token.js";
import { sendError } from "./respond.js";

const adminAuth = (req, res, next) => {
    const token = extractToken(req);

    if (!token) {
        return sendError(res, 401, "No token provided");
    }

    let decoded;
    try {
        decoded = verifyToken(token);
    } catch {
        return sendError(res, 401, "Invalid or expired token");
    }

    // Strict admin validation
    if (!decoded.user || decoded.user.role !== "admin") {
        return sendError(res, 403, "Access denied: Admins only");
    }

    req.admin = {
        id: decoded.user.admin_id,
        username: decoded.user.username,
    };
    req.tokenSrc = decoded.src;

    next();
};

export default adminAuth;
