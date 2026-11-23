// Seed builders for tests. Passwords are test-only fixtures.
import bcrypt from "bcryptjs";
import CompMast from "../../models/CompMast.js";
import UserMast from "../../models/UserMast.js";
import Admin from "../../models/Admin.js";
import WhitelistedDevice from "../../models/WhitelistedDevice.js";
import ItemMast from "../../models/ItemMast.js";
import CustMast from "../../models/CustMast.js";

export const DEVICE = "11111111-2222-4333-8444-555555555555";
export const TEST_PASSWORD = "test-pass-123";

export async function seedCompany(comp_code = "C001", overrides = {}) {
  return CompMast.create({
    comp_code,
    comp_name: `Shop ${comp_code}`,
    comp_address_one: "Line 1",
    comp_address_two: "Line 2",
    comp_phone: "0000000000",
    comp_email: "shop@example.test",
    comp_gst_num: "GSTTEST",
    price_inc: true,
    gst_type: "L",
    prefix: "INV",
    suffix: "A",
    inv_msgs: "Thank you",
    fin_year: "2026",
    ...overrides,
  });
}

export async function seedUser({ comp_code = "C001", user_id = "U1", user_name = "rep1", password = TEST_PASSWORD, user_type = "S" } = {}) {
  return UserMast.create({ comp_code, user_id, user_name, user_password: await bcrypt.hash(password, 4), user_type });
}

export async function seedAdmin({ username = "admin", password = TEST_PASSWORD } = {}) {
  return Admin.create({ username, password: await bcrypt.hash(password, 4) });
}

export async function seedDevice({ comp_code = "C001", mac_address = DEVICE, label = "Test phone" } = {}) {
  return WhitelistedDevice.create({ comp_code, mac_address, label, added_by: "admin" });
}

export async function seedItems(comp_code = "C001", items = []) {
  return ItemMast.insertMany(items.map((i, n) => ({ comp_code, item_code: `I${n + 1}`, item_name: `Item ${n + 1}`, ...i })));
}

export async function seedCustomer({ comp_code = "C001", cust_code = "1001", cust_name = "Customer One", ...rest } = {}) {
  return CustMast.create({ comp_code, cust_code, cust_name, cust_type: "R", ...rest });
}

/** Company + rep + whitelisted device in one go. */
export async function seedTenant(comp_code = "C001", { user_id = "U1", user_name = "rep1", device = DEVICE } = {}) {
  await seedCompany(comp_code);
  await seedUser({ comp_code, user_id, user_name });
  await seedDevice({ comp_code, mac_address: device });
}
