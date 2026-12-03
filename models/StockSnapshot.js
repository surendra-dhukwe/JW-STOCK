
const mongoose = require("mongoose");

const snapshotItemSchema = new mongoose.Schema(
  {
    item: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Item",
      required: true
    },

    // Snapshot ke samay item ka available stock
    stock: {
      type: Number,
      default: 0
    },

    // Snapshot tak ka total approved RECEIVE
    received: {
      type: Number,
      default: 0
    },

    // Snapshot tak ka total approved DISPATCH
    dispatched: {
      type: Number,
      default: 0
    }
  },
  {
    _id: false
  }
);

const schema = new mongoose.Schema(
  {
    // Snapshot banne ka exact time
    snapshotAt: {
      type: Date,
      required: true,
      index: true
    },

    // Snapshot kis admin ne banaya
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },

    // Optional note
    note: {
      type: String,
      default: "",
      trim: true,
      maxlength: 500
    },

    // Sabhi items ka saved stock
    items: {
      type: [snapshotItemSchema],
      default: []
    }
  },
  {
    timestamps: true
  }
);

schema.index({ snapshotAt: -1 });

module.exports =
  mongoose.models.StockSnapshot ||
  mongoose.model("StockSnapshot", schema);
