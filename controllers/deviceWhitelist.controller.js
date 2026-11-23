// controllers/deviceWhitelist.controller.js
//
// Replaces controllers/session.controller.js entirely.
import mongoose from "mongoose";
import WhitelistedDevice from "../models/WhitelistedDevice.js";
import { sendError, sendServerError } from "../middleware/respond.js";

const deviceWhitelistController = {
  // ------------------------------------------
  // ✅ ADMIN: whitelist a MAC/device for a comp_code
  // body: { comp_code, mac_address, label }  (label required — admin names
  // the device at creation time, e.g. "User1 Phone")
  // ------------------------------------------
  addWhitelistedDevice: async (req, res) => {
    try {
      const comp_code = String(req.body?.comp_code || "").trim();
      const mac_address = String(req.body?.mac_address || "").trim();
      const label = String(req.body?.label || "").trim();
      const added_by = req.admin?.username || "";

      if (!comp_code || !mac_address || !label) {
        return sendError(res, 400, "comp_code, mac_address, and label are all required");
      }

      const existing = await WhitelistedDevice.findOne({ comp_code, mac_address }).lean();
      if (existing) {
        return sendError(res, 409, "This device is already whitelisted for this comp_code", {
          data: existing,
        });
      }

      const device = await WhitelistedDevice.create({
        comp_code,
        mac_address,
        label,
        added_by,
      });

      return res.status(201).json({
        message: "Device whitelisted successfully",
        data: device,
      });
    } catch (error) {
      if (error?.code === 11000) {
        return sendError(res, 409, "This device is already whitelisted for this comp_code");
      }
      return sendServerError(res, error, "addWhitelistedDevice");
    }
  },

  // ------------------------------------------
  // ✅ ADMIN: edit a whitelisted device's label (rename)
  // body: { label }
  // ------------------------------------------
  editWhitelistedDevice: async (req, res) => {
    try {
      const { device_id } = req.params;
      const label = String(req.body?.label || "").trim();

      if (!device_id) {
        return sendError(res, 400, "device_id is required");
      }
      if (!label) {
        return sendError(res, 400, "label is required");
      }
      if (!mongoose.Types.ObjectId.isValid(device_id)) {
        return sendError(res, 404, "Whitelisted device not found");
      }

      const updated = await WhitelistedDevice.findByIdAndUpdate(
        device_id,
        { $set: { label } },
        { new: true }
      );

      if (!updated) {
        return sendError(res, 404, "Whitelisted device not found");
      }

      return res.status(200).json({
        message: "Device label updated successfully",
        data: updated,
      });
    } catch (error) {
      return sendServerError(res, error, "editWhitelistedDevice");
    }
  },

  // ------------------------------------------
  // ✅ ADMIN: list whitelisted devices for a comp_code
  // query: ?comp_code=
  // ------------------------------------------
  getWhitelistedDevices: async (req, res) => {
    try {
      const comp_code = String(req.query?.comp_code || "").trim();

      if (!comp_code) {
        return sendError(res, 400, "comp_code is required");
      }

      const devices = await WhitelistedDevice.find({ comp_code })
        .sort({ createdAt: -1 })
        .lean();

      return res.status(200).json({
        comp_code,
        count: devices.length,
        data: devices,
      });
    } catch (error) {
      return sendServerError(res, error, "getWhitelistedDevices");
    }
  },

  // ------------------------------------------
  // ✅ ADMIN: remove a whitelisted device (revoke access)
  // ------------------------------------------
  removeWhitelistedDevice: async (req, res) => {
    try {
      const { device_id } = req.params;

      if (!device_id) {
        return sendError(res, 400, "device_id is required");
      }
      if (!mongoose.Types.ObjectId.isValid(device_id)) {
        return sendError(res, 404, "Whitelisted device not found");
      }

      const result = await WhitelistedDevice.deleteOne({ _id: device_id });

      if (result.deletedCount === 0) {
        return sendError(res, 404, "Whitelisted device not found");
      }

      return res.status(200).json({ message: "Device removed from whitelist" });
    } catch (error) {
      return sendServerError(res, error, "removeWhitelistedDevice");
    }
  },
};

export default deviceWhitelistController;