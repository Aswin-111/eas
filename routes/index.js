import express from "express";
const router = express.Router();


import custController from "../controllers/cust.controller.js";
import auth from "../middleware/auth.js";
import billingAuth from "../middleware/billingAuth.js";
import adminAuth from "../middleware/adminAuth.js";
import deviceWhitelistController from "../controllers/deviceWhitelist.controller.js";
import { login, billingAdminLogin } from "../controllers/auth.controller.js";
import { appGuard, billingRouteGuard } from "../middleware/billingGuard.js";
import { loginLimiter } from "../middleware/loginLimiter.js";

// App (sales rep) routes: JWT + device whitelist + token-origin/tenant guard.
const appAuth = [auth, appGuard];
// Billing-software routes: JWT + comp_code + token-origin/tenant guard.
const billing = [billingAuth, billingRouteGuard];

router.get("/", (req, res) => {
  res.send("Welcome to the API");
});

router.post("/login", loginLimiter, login);
router.post("/billing-admin-sec", loginLimiter, billingAdminLogin);

// ✅ Protected routes (comp_code comes from token)

router.get("/users", adminAuth, custController.getAllUsers);
router.get("/allcust", appAuth, custController.getAllCust);
router.post("/shopdetails", appAuth, custController.getAllShopDetails);
router.post("/orders", appAuth, custController.orders);
router.post("/create-customer", appAuth, custController.createCustomer);
router.get("/order-reports", appAuth, custController.getOrderReports);
router.get(
  "/orders/:ord_no",
  appAuth,
  custController.getOrderDetails
);
router.put("/orders/:ord_no", appAuth, custController.updateOrderDetails);
router.delete("/orders/:ord_no", appAuth, custController.deleteOrder);

router.post("/admin/whitelist-device", adminAuth, deviceWhitelistController.addWhitelistedDevice);
router.get("/admin/whitelisted-devices", adminAuth, deviceWhitelistController.getWhitelistedDevices);
router.patch("/admin/whitelisted-devices/:device_id", adminAuth, deviceWhitelistController.editWhitelistedDevice);
router.delete("/admin/whitelisted-devices/:device_id", adminAuth, deviceWhitelistController.removeWhitelistedDevice);
router.get("/admin/allcust", adminAuth, custController.getAllCustAdmin);
router.get("/admin/compcodes", adminAuth, custController.getAllCompCodes);

router.get("/admin/companies", adminAuth, custController.getAllCompanies);


// ============================================================
// ✅ NEW SYNC ROUTES (Upsert Logic)
// These routes handle the "Update if exists, Insert if new" logic
// based on the composite keys (comp_code + item_code/cust_code/user_id)
// ============================================================
router.get("/sync-status/:batch_id", billing, custController.getSyncStatus);
router.post("/sync-itemmast", billing, custController.syncItemMast);
router.post("/sync-custmast", billing, custController.syncCustMast);
router.post("/sync-usermast", adminAuth, custController.syncUserMast);

// ============================================================

// ✅ Get Pending Orders
router.get("/pending-orders", billing, custController.getPendingOrders);
// ✅ Update Order Status
router.post("/update-order-status", billing, custController.updateOrderStatus);

// ✅ clean duplicates (recommended)
router.post("/deletecompmast",billing, custController.deleteCompMast);
router.post("/deleteitemmast",billing, custController.deleteItemMast);

// ✅ VB6 Pull Endpoints (Mongo -> JSON)
router.get("/pull-ordermast", billing, custController.pullOrderMast);
router.get("/pull-ordertrxfile", billing, custController.pullOrderTrxfile);


router.post("/delete-all-custmast", billing, custController.deleteAllCustMast);
router.post("/delete-all-itemmast", billing, custController.deleteAllItemMast);
router.post("/delete-all-usermast", billing, custController.deleteAllUserMast);
export default router;

