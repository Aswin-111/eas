import express from "express";
const router = express.Router();


import custController from "../controllers/cust.controller.js";
import auth from "../middleware/auth.js";
import billingAuth from "../middleware/billingAuth.js";
import adminAuth from "../middleware/adminAuth.js";
import * as adminCompany from "../controllers/adminCompany.controller.js";
import deviceWhitelistController from "../controllers/deviceWhitelist.controller.js";
import { login, billingAdminLogin } from "../controllers/auth.controller.js";
import { appGuard, billingRouteGuard } from "../middleware/billingGuard.js";
import { loginLimiter } from "../middleware/loginLimiter.js";
import { requireModule, requireAnyModule } from "../middleware/modules.js";
import * as billController from "../controllers/bill.controller.js";
import { getInsightsReport } from "../controllers/insights.controller.js";

// App (sales rep) routes: JWT + device whitelist + token-origin/tenant guard.
const appAuth = [auth, appGuard];
// Billing-software routes: JWT + comp_code + token-origin/tenant guard.
const billing = [billingAuth, billingRouteGuard];
// Module enforcement (docs/billing_mode_spec.md). No settings → orders only.
const orders = requireModule("O");
const bills = requireModule("B");

router.get("/", (req, res) => {
  res.send("Welcome to the API");
});

router.post("/login", loginLimiter, login);
router.post("/billing-admin-sec", loginLimiter, billingAdminLogin);

// ✅ Protected routes (comp_code comes from token)

router.get("/users", adminAuth, custController.getAllUsers);
router.get("/allcust", appAuth, custController.getAllCust);
router.post("/shopdetails", appAuth, custController.getAllShopDetails);
router.post("/orders", appAuth, orders, custController.orders);
router.post("/create-customer", appAuth, custController.createCustomer);
router.get("/order-reports", appAuth, orders, custController.getOrderReports);
// Insights (docs/INSIGHTS.md): orders count with module O, bills with module B.
router.get("/insights", appAuth, requireAnyModule("O", "B"), getInsightsReport);
router.get(
  "/orders/:ord_no",
  appAuth,
  orders,
  custController.getOrderDetails
);
router.put("/orders/:ord_no", appAuth, orders, custController.updateOrderDetails);
router.delete("/orders/:ord_no", appAuth, orders, custController.deleteOrder);

// ✅ Billing mode — app (reps). Bills are immutable: no PUT / DELETE.
router.post("/bills", appAuth, bills, billController.postBill);
router.get("/bills/:id", appAuth, bills, billController.getBill);
router.get("/bill-reports", appAuth, bills, billController.getBillReports);

router.post("/admin/whitelist-device", adminAuth, deviceWhitelistController.addWhitelistedDevice);
router.get("/admin/whitelisted-devices", adminAuth, deviceWhitelistController.getWhitelistedDevices);
router.patch("/admin/whitelisted-devices/:device_id", adminAuth, deviceWhitelistController.editWhitelistedDevice);
router.delete("/admin/whitelisted-devices/:device_id", adminAuth, deviceWhitelistController.removeWhitelistedDevice);
router.get("/admin/allcust", adminAuth, custController.getAllCustAdmin);
router.get("/admin/compcodes", adminAuth, custController.getAllCompCodes);
router.get("/admin/company-modules", adminAuth, adminCompany.listModules);
router.get("/admin/company-modules/:comp_code", adminAuth, adminCompany.getModules);
router.put("/admin/company-modules/:comp_code", adminAuth, adminCompany.putModules);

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
router.post("/sync-compmast", billing, billController.syncCompMast);
router.get("/company-settings", billing, billController.getCompanySettings);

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

// ✅ Billing mode — billing software
router.get("/pending-bills", billing, bills, billController.getPendingBills);
router.get("/pull-billmast", billing, bills, billController.pullBillMast);
router.get("/pull-billtrxfile", billing, bills, billController.pullBillTrxFile);
router.post("/update-bill-status", billing, bills, billController.postUpdateBillStatus);


router.post("/delete-all-custmast", billing, custController.deleteAllCustMast);
router.post("/delete-all-itemmast", billing, custController.deleteAllItemMast);
router.post("/delete-all-usermast", billing, custController.deleteAllUserMast);
export default router;

