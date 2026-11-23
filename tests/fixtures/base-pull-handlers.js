// Verbatim copy of the `main` branch pullOrderMast / pullOrderTrxfile handlers
// (git show main:controllers/cust.controller.js). Only the imports and the
// export wrapper are adjusted. Used by tests/api/vb6-pull-styles.test.js to
// compare base vs branch paging behaviour on identical data. DO NOT "fix".
import mongoose from "mongoose";
import OrdMast from "../../models/OrdMast.js";
import OrdTrxfile from "../../models/OrdTrxfile.js";

export const baseHandlers = {
  pullOrderMast: async (req, res) => {
    try {
      const comp_code = String(req.query.comp_code || req.comp_code || "").trim();
      if (!comp_code) {
        return res.status(400).json({ message: "comp_code missing" });
      }

      const limitNum = Math.min(Number(req.query.limit || 1000), 5000);

      const last_id = req.query.last_id ? String(req.query.last_id).trim() : null;
      const updated_since = req.query.updated_since
        ? String(req.query.updated_since).trim()
        : null;

      const q = { comp_code };

      if (updated_since) {
        const dt = new Date(updated_since);
        if (Number.isNaN(dt.getTime())) {
          return res
            .status(400)
            .json({ message: "updated_since must be a valid date/ISO string" });
        }
        q.updatedAt = { $gt: dt };
      } else if (last_id) {
        if (!mongoose.Types.ObjectId.isValid(last_id)) {
          return res.status(400).json({ message: "last_id must be a valid ObjectId" });
        }
        q._id = { $gt: new mongoose.Types.ObjectId(last_id) };
      }

      const docs = await OrdMast.find(q)
        .sort(updated_since ? { updatedAt: 1, _id: 1 } : { _id: 1 })
        .limit(limitNum)
        .lean();

      if (!docs.length) {
        return res.status(200).json({
          data: [],
          next_last_id: "",
          next_updated_since: updated_since || "",
          count: 0,
        });
      }

      const ordNos = [...new Set(docs.map((d) => d.ord_no))];

      const trxDocs = await OrdTrxfile.find({
        comp_code,
        ord_no: { $in: ordNos },
      }).lean();

      const trxMap = new Map();
      for (const trx of trxDocs) {
        const key = `${trx.comp_code}__${trx.ord_no}`;
        if (!trxMap.has(key)) trxMap.set(key, []);
        trxMap.get(key).push(trx);
      }

      const enrichedDocs = docs.map((doc) => {
        const key = `${doc.comp_code}__${doc.ord_no}`;
        return {
          ...doc,
          trx_files: trxMap.get(key) || [],
        };
      });

      return res.status(200).json({
        data: enrichedDocs,
        next_last_id: docs.length ? String(docs[docs.length - 1]._id) : "",
        next_updated_since: docs.length
          ? docs[docs.length - 1].updatedAt
          : updated_since || "",
        count: enrichedDocs.length,
      });
    } catch (error) {
      console.error("pullOrderMast error:", error);
      return res
        .status(500)
        .json({ message: "Internal server error", error: error.message });
    }
  },

  pullOrderTrxfile: async (req, res) => {
    try {
      const comp_code = String(req.query.comp_code || req.comp_code || "").trim();
      if (!comp_code) {
        return res.status(400).json({ message: "comp_code missing" });
      }

      const limitNum = Math.min(Number(req.query.limit || 2000), 10000);

      const last_id = req.query.last_id ? String(req.query.last_id).trim() : null;
      const updated_since = req.query.updated_since
        ? String(req.query.updated_since).trim()
        : null;

      const q = { comp_code };

      if (updated_since) {
        const dt = new Date(updated_since);
        if (Number.isNaN(dt.getTime())) {
          return res
            .status(400)
            .json({ message: "updated_since must be a valid date/ISO string" });
        }
        q.updatedAt = { $gt: dt };
      } else if (last_id) {
        if (!mongoose.Types.ObjectId.isValid(last_id)) {
          return res.status(400).json({ message: "last_id must be a valid ObjectId" });
        }
        q._id = { $gt: new mongoose.Types.ObjectId(last_id) };
      }

      const docs = await OrdTrxfile.find(q)
        .sort(updated_since ? { updatedAt: 1, _id: 1 } : { _id: 1 })
        .limit(limitNum)
        .lean();

      if (!docs.length) {
        return res.status(200).json({
          data: [],
          next_last_id: "",
          next_updated_since: updated_since || "",
          count: 0,
        });
      }

      const ordNos = [...new Set(docs.map((d) => d.ord_no))];

      const mastDocs = await OrdMast.find({
        comp_code,
        ord_no: { $in: ordNos },
      }).lean();

      const mastMap = new Map();
      for (const mast of mastDocs) {
        const key = `${mast.comp_code}__${mast.ord_no}`;
        mastMap.set(key, mast);
      }

      const enrichedDocs = docs.map((doc) => {
        const key = `${doc.comp_code}__${doc.ord_no}`;
        return {
          ...doc,
          order_mast: mastMap.get(key) || null,
        };
      });

      return res.status(200).json({
        data: enrichedDocs,
        next_last_id: docs.length ? String(docs[docs.length - 1]._id) : "",
        next_updated_since: docs.length
          ? docs[docs.length - 1].updatedAt
          : updated_since || "",
        count: enrichedDocs.length,
      });
    } catch (error) {
      console.error("pullOrderTrxfile error:", error);
      return res
        .status(500)
        .json({ message: "Internal server error", error: error.message });
    }
  },

};
