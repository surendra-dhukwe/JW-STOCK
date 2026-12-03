const router = require("express").Router();
const mongoose = require("mongoose");
const { randomUUID } = require("crypto");

const Transaction = require("../models/Transaction");
const InvoiceDraft = require("../models/InvoiceDraft");
const StockSnapshot = require("../models/StockSnapshot");
const Item = require("../models/Item");
const { auth, adminOnly } = require("../middleware/auth");
const upload = require("../middleware/upload");
const cloudinary = require("../config/cloudinary");

router.use(auth);

// ======================================================
// COMMON HELPERS
// ======================================================

function createError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function parseInvoiceDate(value) {
  if (!value) return null;

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    throw createError("Invalid invoice date.");
  }

  return date;
}

function uploadToCloudinary(buffer) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: "jw-st/transactions",
        resource_type: "image"
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );

    stream.end(buffer);
  });
}

// ======================================================
// INVOICE ENTRY CALCULATION
// ======================================================

function normalizeInvoiceEntry(entry) {
  const qnt = Number(entry.qnt ?? entry.quantity);
  const bags = Number(entry.bags ?? 1);
  const bagPerKg = Number(entry.bagPerKg ?? 0);

  if (!Number.isSafeInteger(qnt) || qnt < 1) {
    throw createError("QNT must be a positive whole number.");
  }

  if (!Number.isSafeInteger(bags) || bags < 1) {
    throw createError("BAGS must be a positive whole number.");
  }

  if (!Number.isFinite(bagPerKg) || bagPerKg < 0) {
    throw createError("BAG PR KG must be a valid non-negative number.");
  }

  const calculatedQuantity = qnt * bags;
  const calculatedKg = bags * bagPerKg;

  const manualTotalQuantity =
    entry.manualTotalQuantity === true ||
    entry.manualTotalQuantity === "true";

  const manualTotalKg =
    entry.manualTotalKg === true ||
    entry.manualTotalKg === "true";

  const totalQuantity = manualTotalQuantity
    ? Number(entry.totalQuantity)
    : calculatedQuantity;

  const totalKg = manualTotalKg
    ? Number(entry.totalKg)
    : calculatedKg;

  if (!Number.isSafeInteger(totalQuantity) || totalQuantity < 1) {
    throw createError("TOT. QNT. must be a positive whole number.");
  }

  if (!Number.isFinite(totalKg) || totalKg < 0) {
    throw createError("TOT. K.G. must be a valid non-negative number.");
  }

  return {
    qnt,
    bags,
    bagPerKg,
    totalQuantity,
    totalKg,
    quantity: totalQuantity,
    manualTotalQuantity,
    manualTotalKg
  };
}

function validateEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw createError("Add at least one item to the invoice.");
  }

  if (entries.length > 100) {
    throw createError("Maximum 100 items are allowed in one invoice.");
  }

  return entries.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw createError("Invalid invoice item.");
    }

    if (!entry.itemId || !mongoose.isValidObjectId(String(entry.itemId))) {
      throw createError(
        "Select an existing item from Item Master for every invoice row."
      );
    }

    return {
      ...entry,
      ...normalizeInvoiceEntry(entry)
    };
  });
}

// ======================================================
// INVOICE DRAFT HELPERS
// ======================================================

function normalizeDraftItems(items) {
  if (!Array.isArray(items)) {
    throw createError("Invalid draft items.");
  }

  if (items.length > 100) {
    throw createError("Maximum 100 items are allowed in one draft.");
  }

  return items.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw createError("Invalid draft item.");
    }

    const itemId =
      entry.itemId && mongoose.isValidObjectId(String(entry.itemId))
        ? entry.itemId
        : null;

    const numberOrNull = value => {
      if (value === "" || value === null || value === undefined) {
        return null;
      }

      const number = Number(value);
      return Number.isFinite(number) ? number : null;
    };

    return {
      itemId,
      code: String(entry.code || "").trim().slice(0, 50),
      name: String(entry.name || "").trim().slice(0, 200),
      qnt: numberOrNull(entry.qnt),
      bags: numberOrNull(entry.bags),
      bagPerKg: numberOrNull(entry.bagPerKg),
      totalQuantity: numberOrNull(entry.totalQuantity),
      totalKg: numberOrNull(entry.totalKg),
      manualTotalQuantity:
        entry.manualTotalQuantity === true ||
        entry.manualTotalQuantity === "true",
      manualTotalKg:
        entry.manualTotalKg === true ||
        entry.manualTotalKg === "true"
    };
  });
}

function draftPayload(body) {
  const type = String(body.type || "RECEIVE").trim().toUpperCase();

  if (!["RECEIVE", "DISPATCH"].includes(type)) {
    throw createError("Invalid invoice type.");
  }

  return {
    type,
    invoiceNumber: String(body.invoiceNumber || "").trim().slice(0, 80),
    invoiceDate: parseInvoiceDate(body.invoiceDate),
    note: String(body.note || "").slice(0, 1000),
    items: normalizeDraftItems(body.items || [])
  };
}

// ======================================================
// ITEM / STOCK HELPERS
// ======================================================

async function findExistingItem(entry, session) {
  if (!entry.itemId || !mongoose.isValidObjectId(String(entry.itemId))) {
    throw createError("Select an existing item from Item Master.");
  }

  const item = await Item.findById(entry.itemId).session(session);

  if (!item) {
    throw createError("Selected item was not found in Item Master.");
  }

  const submittedCode = String(entry.code || "").trim().toUpperCase();
  const actualCode = String(item.code || "").trim().toUpperCase();

  if (submittedCode && submittedCode !== actualCode) {
    throw createError(
      "Selected item CODE does not match Item Master. Please select the item again."
    );
  }

  return item;
}

async function lockItems(itemIds, session) {
  const sortedIds = [...new Set(itemIds.map(String))].sort();

  for (const itemId of sortedIds) {
    const result = await Item.updateOne(
      { _id: itemId },
      { $inc: { stockVersion: 1 } },
      { session }
    );

    if (result.matchedCount !== 1) {
      throw createError(`Item not found: ${itemId}`, 404);
    }
  }

  return sortedIds;
}

/*
  Snapshot calculation rule:

  Latest snapshot = base stock.
  Approved transactions created OR reviewed after that snapshot
  are added to the base.

  This also handles entries created before a snapshot but approved
  after the snapshot, because reviewedAt will be after snapshotAt.
*/

async function getSnapshotAwareTotals(itemIds, session = null) {
  const latestSnapshot = await StockSnapshot.findOne()
    .sort({ snapshotAt: -1 })
    .session(session);

  const ids = itemIds.map(id => new mongoose.Types.ObjectId(String(id)));

  const result = new Map();

  for (const id of ids) {
    result.set(String(id), {
      received: 0,
      dispatched: 0
    });
  }

  if (latestSnapshot) {
    for (const saved of latestSnapshot.items || []) {
      const key = String(saved.item);

      if (!result.has(key)) continue;

      result.set(key, {
        received: Number(saved.received || 0),
        dispatched: Number(saved.dispatched || 0)
      });
    }
  }

  const match = {
    status: "approved",
    item: { $in: ids }
  };

  if (latestSnapshot) {
    match.$or = [
      { createdAt: { $gt: latestSnapshot.snapshotAt } },
      { reviewedAt: { $gt: latestSnapshot.snapshotAt } }
    ];
  }

  let aggregate = Transaction.aggregate([
    { $match: match },
    {
      $group: {
        _id: {
          item: "$item",
          type: "$type"
        },
        quantity: { $sum: "$quantity" }
      }
    }
  ]);

  if (session) aggregate = aggregate.session(session);

  const changes = await aggregate;

  for (const row of changes) {
    const key = String(row._id.item);

    if (!result.has(key)) continue;

    const totals = result.get(key);

    if (row._id.type === "RECEIVE") {
      totals.received += row.quantity;
    } else if (row._id.type === "DISPATCH") {
      totals.dispatched += row.quantity;
    }
  }

  return result;
}

async function getGlobalSnapshotSummary(session = null) {
  const items = await Item.find().select("_id").session(session).lean();

  if (!items.length) {
    return {
      receive: 0,
      dispatch: 0
    };
  }

  const totals = await getSnapshotAwareTotals(
    items.map(item => item._id),
    session
  );

  let receive = 0;
  let dispatch = 0;

  for (const value of totals.values()) {
    receive += value.received;
    dispatch += value.dispatched;
  }

  return { receive, dispatch };
}

// ======================================================
// DASHBOARD SUMMARY
// ======================================================

router.get("/summary", async (req, res) => {
  try {
    const filter = req.user.role === "admin"
      ? {}
      : { createdBy: req.user._id };

    const totals = await Transaction.aggregate([
      { $match: filter },
      {
        $group: {
          _id: {
            status: "$status",
            type: "$type"
          },
          quantity: { $sum: "$quantity" },
          count: { $sum: 1 }
        }
      }
    ]);

    const summary = {
      pending: 0,
      receive: 0,
      dispatch: 0
    };

    for (const row of totals) {
      if (row._id.status === "pending") {
        summary.pending += row.count;
      }

      if (
        req.user.role !== "admin" &&
        row._id.status === "approved" &&
        row._id.type === "RECEIVE"
      ) {
        summary.receive += row.quantity;
      }

      if (
        req.user.role !== "admin" &&
        row._id.status === "approved" &&
        row._id.type === "DISPATCH"
      ) {
        summary.dispatch += row.quantity;
      }
    }

    if (req.user.role === "admin") {
      const stockSummary = await getGlobalSnapshotSummary();
      summary.receive = stockSummary.receive;
      summary.dispatch = stockSummary.dispatch;
    }

    return res.json(summary);
  } catch (error) {
    console.error("Dashboard summary error:", error);

    return res.status(500).json({
      message: "Unable to load dashboard summary."
    });
  }
});

// ======================================================
// RECENT TRANSACTIONS
// ======================================================

router.get("/recent", async (req, res) => {
  try {
    const filter = req.user.role === "admin"
      ? {}
      : { createdBy: req.user._id };

    const rows = await Transaction.find(filter)
      .populate("item", "code name image unit")
      .populate("createdBy", "name username")
      .populate("reviewedBy", "name username")
      .populate("validatedBy", "name username")
      .sort({ createdAt: -1 })
      .limit(8)
      .lean();

    return res.json(rows);
  } catch (error) {
    console.error("Recent transactions error:", error);

    return res.status(500).json({
      message: "Unable to load transactions."
    });
  }
});

// ======================================================
// INVOICE DRAFT APIs
// ======================================================

router.get("/drafts", async (req, res) => {
  try {
    const drafts = await InvoiceDraft.find({
      createdBy: req.user._id
    })
      .sort({ updatedAt: -1 })
      .lean();

    return res.json(drafts);
  } catch (error) {
    console.error("Get drafts error:", error);

    return res.status(500).json({
      message: "Unable to load invoice drafts."
    });
  }
});

router.post("/drafts", async (req, res) => {
  try {
    const payload = draftPayload(req.body);

    const draft = await InvoiceDraft.create({
      ...payload,
      createdBy: req.user._id,
      lastSavedAt: new Date()
    });

    return res.status(201).json({
      message: "Invoice draft saved.",
      draft
    });
  } catch (error) {
    console.error("Create draft error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to save draft."
    });
  }
});

router.patch("/drafts/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid draft ID."
      });
    }

    const payload = draftPayload(req.body);

    const draft = await InvoiceDraft.findOneAndUpdate(
      {
        _id: req.params.id,
        createdBy: req.user._id
      },
      {
        $set: {
          ...payload,
          lastSavedAt: new Date()
        }
      },
      {
        new: true,
        runValidators: true
      }
    );

    if (!draft) {
      return res.status(404).json({
        message: "Draft not found."
      });
    }

    return res.json({
      message: "Draft updated successfully.",
      draft
    });
  } catch (error) {
    console.error("Update draft error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to update draft."
    });
  }
});

router.delete("/drafts/:id", async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid draft ID."
      });
    }

    const result = await InvoiceDraft.deleteOne({
      _id: req.params.id,
      createdBy: req.user._id
    });

    if (!result.deletedCount) {
      return res.status(404).json({
        message: "Draft not found."
      });
    }

    return res.json({
      message: "Draft deleted successfully."
    });
  } catch (error) {
    console.error("Delete draft error:", error);

    return res.status(500).json({
      message: "Unable to delete draft."
    });
  }
});

// ======================================================
// STOCK SNAPSHOT APIs — ADMIN ONLY
// ======================================================

// Create a new snapshot of current stock and lifetime totals.
router.post("/snapshots", adminOnly, async (req, res) => {
  let session;

  try {
    session = await mongoose.startSession();

    let createdSnapshot = null;

    await session.withTransaction(async () => {
      const snapshotAt = new Date();

      const items = await Item.find()
        .select("_id")
        .session(session)
        .lean();

      const latestSnapshot = await StockSnapshot.findOne()
        .sort({ snapshotAt: -1 })
        .session(session);

      const totals = new Map();

      for (const item of items) {
        totals.set(String(item._id), {
          received: 0,
          dispatched: 0
        });
      }

      if (latestSnapshot) {
        for (const saved of latestSnapshot.items || []) {
          const key = String(saved.item);

          if (!totals.has(key)) continue;

          totals.set(key, {
            received: Number(saved.received || 0),
            dispatched: Number(saved.dispatched || 0)
          });
        }
      }

      const match = {
        status: "approved"
      };

      if (latestSnapshot) {
        match.$or = [
          { createdAt: { $gt: latestSnapshot.snapshotAt } },
          { reviewedAt: { $gt: latestSnapshot.snapshotAt } }
        ];
      }

      const changes = await Transaction.aggregate([
        { $match: match },
        {
          $group: {
            _id: {
              item: "$item",
              type: "$type"
            },
            quantity: { $sum: "$quantity" }
          }
        }
      ]).session(session);

      for (const row of changes) {
        const key = String(row._id.item);

        if (!totals.has(key)) continue;

        const value = totals.get(key);

        if (row._id.type === "RECEIVE") {
          value.received += row.quantity;
        } else if (row._id.type === "DISPATCH") {
          value.dispatched += row.quantity;
        }
      }

      const snapshotItems = items.map(item => {
        const value = totals.get(String(item._id)) || {
          received: 0,
          dispatched: 0
        };

        return {
          item: item._id,
          received: value.received,
          dispatched: value.dispatched,
          stock: value.received - value.dispatched
        };
      });

      const docs = await StockSnapshot.create(
        [
          {
            snapshotAt,
            createdBy: req.user._id,
            note: String(req.body.note || "").trim().slice(0, 500),
            items: snapshotItems
          }
        ],
        { session }
      );

      createdSnapshot = docs[0];
    });

    return res.status(201).json({
      message: "Stock snapshot created successfully.",
      snapshot: createdSnapshot
    });
  } catch (error) {
    console.error("Create stock snapshot error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to create stock snapshot."
    });
  } finally {
    if (session) await session.endSession();
  }
});

// List snapshots.
router.get("/snapshots", adminOnly, async (req, res) => {
  try {
    const snapshots = await StockSnapshot.find()
      .populate("createdBy", "name username")
      .sort({ snapshotAt: -1 })
      .select("snapshotAt createdBy note items createdAt")
      .lean();

    const result = snapshots.map(snapshot => ({
      ...snapshot,
      itemCount: snapshot.items?.length || 0,
      totalReceived: (snapshot.items || []).reduce(
        (sum, item) => sum + Number(item.received || 0),
        0
      ),
      totalDispatched: (snapshot.items || []).reduce(
        (sum, item) => sum + Number(item.dispatched || 0),
        0
      ),
      totalStock: (snapshot.items || []).reduce(
        (sum, item) => sum + Number(item.stock || 0),
        0
      )
    }));

    return res.json(result);
  } catch (error) {
    console.error("Get snapshots error:", error);

    return res.status(500).json({
      message: "Unable to load stock snapshots."
    });
  }
});

// View one snapshot with item details.
router.get("/snapshots/:id", adminOnly, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid snapshot ID."
      });
    }

    const snapshot = await StockSnapshot.findById(req.params.id)
      .populate("createdBy", "name username")
      .populate("items.item", "code name unit image")
      .lean();

    if (!snapshot) {
      return res.status(404).json({
        message: "Snapshot not found."
      });
    }

    return res.json(snapshot);
  } catch (error) {
    console.error("Get snapshot detail error:", error);

    return res.status(500).json({
      message: "Unable to load snapshot details."
    });
  }
});

// ======================================================
// GET ALL TRANSACTIONS
// ======================================================

router.get("/", async (req, res) => {
  try {
    const filter = req.user.role === "admin"
      ? {}
      : { createdBy: req.user._id };

    const rows = await Transaction.find(filter)
      .populate("item", "code name image unit description")
      .populate("createdBy", "name username")
      .populate("reviewedBy", "name username")
      .populate("validatedBy", "name username")
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();

    return res.json(rows);
  } catch (error) {
    console.error("Get transactions error:", error);

    return res.status(500).json({
      message: "Unable to load transactions."
    });
  }
});

// ======================================================
// CREATE INVOICE
// ======================================================

router.post(
  "/",
  (req, res, next) => {
    upload.single("image")(req, res, error => {
      if (error) {
        return res.status(400).json({
          message: error.message || "Image upload failed."
        });
      }

      next();
    });
  },
  async (req, res) => {
    let session;

    try {
      const type = String(req.body.type || "").trim().toUpperCase();

      if (!["RECEIVE", "DISPATCH"].includes(type)) {
        return res.status(400).json({
          message: "Invalid transaction type."
        });
      }

      let entries = [];

      if (req.body.items) {
        try {
          entries = JSON.parse(req.body.items);
        } catch {
          return res.status(400).json({
            message: "Invalid items data."
          });
        }
      } else if (req.body.itemId) {
        entries = [{
          itemId: req.body.itemId,
          qnt: req.body.quantity,
          bags: 1,
          bagPerKg: 0
        }];
      }

      entries = validateEntries(entries);

      const invoiceDate = parseInvoiceDate(req.body.invoiceDate);
      const invoiceNumber = String(req.body.invoiceNumber || "")
        .trim()
        .slice(0, 80);

      const note = String(req.body.note || "").slice(0, 1000);

      let imageUrl = "";

      if (req.file) {
        const result = await uploadToCloudinary(req.file.buffer);
        imageUrl = result.secure_url;
      }

      session = await mongoose.startSession();

      let responseData = null;

      await session.withTransaction(async () => {
        const normalized = [];

        for (const entry of entries) {
          const item = await findExistingItem(entry, session);

          normalized.push({
            item: item._id,
            qnt: entry.qnt,
            bags: entry.bags,
            bagPerKg: entry.bagPerKg,
            totalKg: entry.totalKg,
            totalQuantity: entry.totalQuantity,
            manualTotalQuantity: entry.manualTotalQuantity,
            manualTotalKg: entry.manualTotalKg
          });
        }

        // Negative DISPATCH stock is intentionally allowed.
        const batchId = randomUUID();

        const documents = normalized.map(entry => ({
          item: entry.item,
          type,
          qnt: entry.qnt,
          bags: entry.bags,
          bagPerKg: entry.bagPerKg,
          totalKg: entry.totalKg,
          totalQuantity: entry.totalQuantity,
          quantity: entry.totalQuantity,
          manualTotalQuantity: entry.manualTotalQuantity,
          manualTotalKg: entry.manualTotalKg,
          batchId,
          invoiceNumber,
          invoiceDate,
          note,
          image: imageUrl,
          createdBy: req.user._id,
          status: "pending"
        }));

        const created = await Transaction.insertMany(
          documents,
          { session }
        );

        responseData = {
          message: `${created.length} item entries sent for admin approval.`,
          batchId,
          invoiceNumber,
          totalItems: created.length,
          totalQuantity: created.reduce(
            (sum, row) => sum + row.totalQuantity,
            0
          ),
          totalKg: created.reduce(
            (sum, row) => sum + row.totalKg,
            0
          ),
          transactions: created
        };
      });

      if (req.body.draftId && mongoose.isValidObjectId(req.body.draftId)) {
        await InvoiceDraft.deleteOne({
          _id: req.body.draftId,
          createdBy: req.user._id
        });
      }

      return res.status(201).json(responseData);
    } catch (error) {
      console.error("Create transaction error:", error);

      return res.status(error.status || 500).json({
        message: error.message || "Could not create invoice."
      });
    } finally {
      if (session) await session.endSession();
    }
  }
);

// ======================================================
// ADMIN: APPROVE / REJECT INVOICE BATCH
// ======================================================

router.patch("/batch/:batchId/review", adminOnly, async (req, res) => {
  let session;

  try {
    const decision = String(req.body.decision || "").toLowerCase();
    const reason = String(req.body.reason || "Rejected by admin").slice(0, 300);

    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({
        message: "Invalid decision."
      });
    }

    const batchId = String(req.params.batchId || "");

    if (!batchId || batchId.length > 100) {
      return res.status(400).json({
        message: "Invalid invoice batch ID."
      });
    }

    session = await mongoose.startSession();

    let reviewedCount = 0;

    await session.withTransaction(async () => {
      const rows = await Transaction.find({ batchId }).session(session);

      if (!rows.length) {
        throw createError("Invoice batch not found.", 404);
      }

      if (rows.some(row => row.status !== "pending")) {
        throw createError(
          "This invoice has already been reviewed. All entries must be pending.",
          409
        );
      }

      if (rows.some(row => row.type !== rows[0].type)) {
        throw createError(
          "Invoice contains inconsistent transaction types.",
          409
        );
      }

      await lockItems(rows.map(row => row.item), session);

      // Negative DISPATCH stock is intentionally allowed.
      const newStatus = decision === "approve" ? "approved" : "rejected";

      const reviewedAt = new Date();

      const result = await Transaction.updateMany(
        {
          _id: { $in: rows.map(row => row._id) },
          status: "pending"
        },
        {
          $set: {
            status: newStatus,
            reviewedBy: req.user._id,
            reviewedAt,
            rejectionReason: decision === "reject" ? reason : ""
          }
        },
        { session }
      );

      if (result.modifiedCount !== rows.length) {
        throw createError(
          "Invoice review conflict. Please refresh and try again.",
          409
        );
      }

      reviewedCount = rows.length;
    });

    return res.json({
      message:
        `Invoice ${decision === "approve" ? "approved" : "rejected"} successfully. ${reviewedCount} entries reviewed.`,
      reviewedCount
    });
  } catch (error) {
    console.error("Invoice review error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to review invoice."
    });
  } finally {
    if (session) await session.endSession();
  }
});

// ======================================================
// USER: VALIDATE OWN REVIEWED ENTRY
// ======================================================

router.patch("/:id/validate", async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid transaction ID."
      });
    }

    const tx = await Transaction.findById(id);

    if (!tx) {
      return res.status(404).json({
        message: "Transaction not found."
      });
    }

    if (String(tx.createdBy) !== String(req.user._id)) {
      return res.status(403).json({
        message: "You can validate only your own entries."
      });
    }

    if (tx.status === "pending") {
      return res.status(409).json({
        message: "You can validate this entry after admin review."
      });
    }

    if (tx.isValidated) {
      return res.status(409).json({
        message: "This entry has already been validated."
      });
    }

    tx.isValidated = true;
    tx.validatedBy = req.user._id;
    tx.validatedAt = new Date();

    await tx.save();

    await tx.populate("validatedBy", "name username");

    return res.json({
      message: "Entry validated successfully.",
      transaction: tx
    });
  } catch (error) {
    console.error("Validate transaction error:", error);

    return res.status(500).json({
      message: "Unable to validate entry."
    });
  }
});

// ======================================================
// ADMIN: LEGACY SINGLE ENTRY REVIEW
// ======================================================

router.patch("/:id/review", adminOnly, async (req, res) => {
  let session;

  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({
        message: "Invalid transaction ID."
      });
    }

    const decision = String(req.body.decision || "").toLowerCase();
    const reason = String(req.body.reason || "Rejected by admin").slice(0, 300);

    if (!["approve", "reject"].includes(decision)) {
      return res.status(400).json({
        message: "Invalid decision."
      });
    }

    session = await mongoose.startSession();

    let responseTransaction = null;

    await session.withTransaction(async () => {
      const tx = await Transaction.findById(req.params.id).session(session);

      if (!tx) {
        throw createError("Transaction not found.", 404);
      }

      if (tx.batchId) {
        throw createError(
          "This entry belongs to an invoice. Please review the complete invoice batch.",
          409
        );
      }

      if (tx.status !== "pending") {
        throw createError("This entry has already been reviewed.", 409);
      }

      await lockItems([tx.item], session);

      tx.status = decision === "approve" ? "approved" : "rejected";
      tx.rejectionReason = decision === "reject" ? reason : "";
      tx.reviewedBy = req.user._id;
      tx.reviewedAt = new Date();

      await tx.save({ session });

      responseTransaction = tx;
    });

    return res.json({
      message: `Entry ${responseTransaction.status}.`,
      transaction: responseTransaction
    });
  } catch (error) {
    console.error("Transaction review error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to review transaction."
    });
  } finally {
    if (session) await session.endSession();
  }
});

// ======================================================
// ADMIN: DELETE ONE ENTRY
// Can delete pending, approved or rejected entries.
// Can also delete an entry belonging to an invoice batch.
// ======================================================

router.delete("/:id", adminOnly, async (req, res) => {
  let session;

  try {
    const { id } = req.params;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({
        message: "Invalid transaction ID."
      });
    }

    session = await mongoose.startSession();

    let deletedTransaction = null;

    await session.withTransaction(async () => {
      const tx = await Transaction.findById(id).session(session);

      if (!tx) {
        throw createError("Entry not found.", 404);
      }

      await lockItems([tx.item], session);

      deletedTransaction = {
        id: String(tx._id),
        status: tx.status,
        batchId: tx.batchId || "",
        quantity: tx.quantity
      };

      // Snapshot baseline is preserved.
      // Approved transactions after the snapshot are removed from
      // the live delta automatically when this entry is deleted.
      await Transaction.deleteOne(
        { _id: tx._id },
        { session }
      );
    });

    return res.json({
      message: "Entry deleted successfully.",
      deleted: deletedTransaction
    });
  } catch (error) {
    console.error("Delete transaction error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to delete entry."
    });
  } finally {
    if (session) await session.endSession();
  }
});

// ======================================================
// ADMIN: DELETE COMPLETE INVOICE
// Can delete pending, approved or rejected invoice.
// ======================================================

router.delete("/batch/:batchId", adminOnly, async (req, res) => {
  let session;

  try {
    const batchId = String(req.params.batchId || "");

    if (!batchId || batchId.length > 100) {
      return res.status(400).json({
        message: "Invalid invoice batch ID."
      });
    }

    session = await mongoose.startSession();

    let deletedCount = 0;

    await session.withTransaction(async () => {
      const rows = await Transaction.find({ batchId }).session(session);

      if (!rows.length) {
        throw createError("Invoice not found.", 404);
      }

      await lockItems(rows.map(row => row.item), session);

      const result = await Transaction.deleteMany(
        { batchId },
        { session }
      );

      deletedCount = result.deletedCount;
    });

    return res.json({
      message: `Invoice deleted successfully. ${deletedCount} entries removed.`,
      deletedCount
    });
  } catch (error) {
    console.error("Delete invoice error:", error);

    return res.status(error.status || 500).json({
      message: error.message || "Unable to delete invoice."
    });
  } finally {
    if (session) await session.endSession();
  }
});

module.exports = router;