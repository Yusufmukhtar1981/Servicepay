const crypto = require("crypto");
const mongoose = require("mongoose");

const MarketplaceOrder = require("../models/marketplaceOrder.model");
const MarketplaceProduct = require("../models/marketplace.model");
const MarketplaceMerchant = require("../models/marketplaceMerchant.model");
const Transaction = require("../models/transaction.model");
const User = require("../models/user.model");
const { postDebit, postCredit } = require("../services/ledger.service");
const {
  reconcileReferralReward,
  enqueueReferralRewardEvent,
} = require("../services/referralReward.service");
const { authorizeTransaction } = require("../services/biometric.service");
const marketplacePolicy = require("../services/marketplacePolicy.service");
const { createInAppNotification } = require("../services/inAppNotification.service");
const {
  MAX_MARKETPLACE_IMAGE_BYTES,
  SUPPORTED_MARKETPLACE_IMAGE_TYPES,
  getMarketplaceImageMimeType,
  hasSupportedMarketplaceImageSignature,
  uploadMarketplaceProductImage,
  isSafeImageUrl,
  confirmedImage,
  imageReceipt,
  resolveProductImages,
} = require("../services/marketplaceImage.service");
const productReview = require("../services/marketplaceProductReview.service");

const PRODUCT_STATUSES = new Set([
  "PENDING",
  "ACTIVE",
  "REJECTED",
  "SUSPENDED",
]);

const SELLER_ORDER_TRANSITIONS = {
  PAID: ["ACCEPTED"],
  ACCEPTED: ["PROCESSING"],
  PROCESSING: ["READY"],
  READY: ["SHIPPED"],
};

const LEGACY_PAID_SELLER_TRANSITIONS = {
  PLACED: ["ACCEPTED"],
  CONFIRMED: ["ACCEPTED"],
  READY_FOR_DELIVERY: ["SHIPPED"],
};

const getUserId = (req) =>
  req.user?._id || req.user?.id || null;

const toMoney = (value) => {
  const amount = Number(value);

  if (!Number.isFinite(amount)) {
    return null;
  }

  return Math.round((amount + Number.EPSILON) * 100) / 100;
};

const generateOrderReference = () =>
  `SPM-${Date.now()}-${crypto
    .randomBytes(4)
    .toString("hex")
    .toUpperCase()}`;

const cleanText = (value, maxLength = 500) =>
  String(value || "").trim().slice(0, maxLength);

const getIdempotencyKey = (req) =>
  cleanText(
    req.get?.("idempotency-key") ||
      req.body?.idempotencyKey,
    160
  );

const normalizeImageUrls = (body = {}) => {
  const candidates = [
    ...(Array.isArray(body.imageUrls) ? body.imageUrls : []),
    ...(Array.isArray(body.images) ? body.images : []),
    body.imageUrl,
  ];

  return [
    ...new Set(
      candidates
        .map((value) => cleanText(value, 2000))
        .filter(Boolean)
        .filter(isSafeImageUrl)
    ),
  ];
};

const normalizeCartItems = (items) => {
  if (!Array.isArray(items) || items.length === 0) {
    return {
      error: "Your Marketplace cart is empty.",
      items: [],
    };
  }

  const quantities = new Map();

  for (const rawItem of items) {
    const productId = String(
      rawItem?.productId ||
        rawItem?.product ||
        rawItem?._id ||
        rawItem?.id ||
        ""
    ).trim();
    const quantity = Number.parseInt(
      String(rawItem?.quantity ?? 1),
      10
    );

    if (!mongoose.isValidObjectId(productId)) {
      return {
        error: "Each Marketplace cart item must have a valid product ID.",
        items: [],
      };
    }

    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 100
    ) {
      return {
        error: "Marketplace item quantities must be between 1 and 100.",
        items: [],
      };
    }

    quantities.set(
      productId,
      (quantities.get(productId) || 0) + quantity
    );
  }

  const normalized = [...quantities.entries()].map(
    ([productId, quantity]) => ({
      productId,
      quantity,
    })
  );

  if (normalized.some((item) => item.quantity > 100)) {
    return {
      error: "Marketplace item quantities must be between 1 and 100.",
      items: [],
    };
  }

  return { error: "", items: normalized };
};

const getMerchantForUser = async (userId, session = null) => {
  const query = MarketplaceMerchant.findOne({
    user: userId,
  });

  if (session) {
    query.session(session);
  }

  return query;
};

const activeMerchant = (merchant) =>
  merchant &&
  String(merchant.status || "ACTIVE").toUpperCase() ===
    "ACTIVE";

const getSingleMerchantId = (order) => {
  const merchants = [
    ...new Set(
      (order?.items || [])
        .map((item) => String(item?.merchant || "").trim())
        .filter(Boolean)
    ),
  ];

  return merchants.length === 1 ? merchants[0] : "";
};

const marketplaceError = (message, statusCode = 409, code = "") =>
  Object.assign(new Error(message), { statusCode, code });

async function verifyOriginalMarketplacePayment(order, session) {
  const transaction = await Transaction.findOne({
    _id: order.transaction, customerId: order.buyer, serviceType: "MARKETPLACE",
    provider: "SERVICEPAY_WALLET", status: "SUCCESSFUL",
    amount: order.totalAmount, reference: order.paymentReference,
  }).session(session).lean();
  const debit = transaction && await require("../models/ledgerEntry.model").findOne({
    _id: order.ledgerEntry, user: order.buyer, direction: "DEBIT", status: "POSTED",
    service: "MARKETPLACE", amount: order.totalAmount,
    transactionId: transaction._id, reference: order.paymentReference,
  }).session(session).lean();
  if (!debit) throw marketplaceError(
    "The original Marketplace wallet payment could not be verified. Support review is required.",
    409, "MARKETPLACE_PAYMENT_EVIDENCE_REQUIRED",
  );
}

const restoreOrderStock = async (order, session) => {
  for (const item of order.items || []) {
    const quantity = Number(item?.quantity || 0);
    if (!item?.product || !Number.isInteger(quantity) || quantity < 1) {
      throw marketplaceError(
        "This Marketplace order has invalid stock data and requires support review.",
        409,
        "INVALID_ORDER_STOCK"
      );
    }

    await MarketplaceProduct.updateOne(
      { _id: item.product },
      { $inc: { stock: quantity } },
      { session }
    );
  }
};

const serializeProduct = (product, includeReview = false) =>
  productReview.serializeProduct(product, { includeReview: includeReview === true });

exports.listProducts = async (req, res) => {
  try {
    const q = cleanText(req.query.q, 120);
    const category = cleanText(req.query.category, 120);
    const state = cleanText(req.query.state, 120);
    const page = Math.max(Number(req.query.page) || 1, 1);
    const limit = Math.min(
      Math.max(Number(req.query.limit) || 30, 1),
      100
    );

    const filter = { status: "ACTIVE" };

    if (category) {
      filter.category = category;
    }

    if (state) {
      filter.state = state;
    }

    if (q) {
      filter.$text = { $search: q };
    }

    const [products, total, categories] = await Promise.all([
      MarketplaceProduct.find(filter)
        .sort({ featured: -1, createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      MarketplaceProduct.countDocuments(filter),
      MarketplaceProduct.distinct("category", {
        status: "ACTIVE",
      }),
    ]);

    return res.json({
      success: true,
      products: products.map(serializeProduct),
      total,
      page,
      limit,
      categories: categories
        .map((item) => cleanText(item, 120))
        .filter(Boolean)
        .sort(),
    });
  } catch (error) {
    console.error("MARKETPLACE_LIST_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace products.",
    });
  }
};

exports.getProduct = async (req, res) => {
  try {
    const productId = String(req.params.productId || "").trim();

    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace product ID.",
      });
    }

    const product = await MarketplaceProduct.findOne({
      _id: productId,
      status: "ACTIVE",
    }).lean();

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Marketplace product not found.",
      });
    }

    return res.json({
      success: true,
      product: serializeProduct(product),
    });
  } catch (error) {
    console.error("MARKETPLACE_PRODUCT_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace product.",
    });
  }
};

const getProductPayload = (body, { requireImage = false } = {}) => {
  const title = cleanText(body.title, 180);
  const category = cleanText(body.category || "General", 120);
  const description = cleanText(body.description, 4000);
  const price = toMoney(body.price);
  const stock = Number(body.stock);
  const images = normalizeImageUrls(body);

  if (!title || price === null) {
    return {
      error: "Product name and price are required.",
    };
  }

  if (price <= 0) {
    return {
      error: "Product price must be greater than zero.",
    };
  }

  if (
    !Number.isInteger(stock) ||
    stock < 0
  ) {
    return {
      error: "Stock quantity must be a whole number of zero or more.",
    };
  }

  if (requireImage && images.length === 0) {
    return {
      error:
        "Add at least one valid product image before saving this product.",
    };
  }

  return {
    error: "",
    payload: {
      title,
      description,
      category,
      price,
      stock,
      imageUrl: images[0] || cleanText(body.imageUrl, 2000),
      imageUrls: images,
      sku: cleanText(body.sku, 120),
      brand: cleanText(body.brand, 120),
      condition: cleanText(body.condition, 120),
      weight: cleanText(body.weight, 120),
      state: cleanText(body.state, 120),
      lga: cleanText(body.lga, 120),
    },
  };
};

exports.createProduct = async (req, res) => {
  try {
    productReview.assertMerchantFields(req.body || {});
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!activeMerchant(merchant)) {
      return res.status(403).json({
        success: false,
        message:
          "Create and activate your Marketplace seller account before adding products.",
      });
    }

    const { error, payload } = getProductPayload(req.body || {}, {
      requireImage: true,
    });

    if (error) {
      return res.status(400).json({
        success: false,
        message: error,
      });
    }
    const images = await resolveProductImages({ body: req.body, userId });

    const product = await MarketplaceProduct.create({
      ...payload,
      ...images,
      merchant: userId,
      branchId: merchant.branchId || req.user?.branchId || null,
      merchantName:
        merchant.storeName ||
        req.user?.fullName ||
        "ServicePay Store",
      status: "PENDING",
    });

    return res.status(201).json({
      success: true,
      message: "Product submitted for Marketplace approval.",
      product: serializeProduct(product, true),
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error("MARKETPLACE_CREATE_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to create Marketplace product.",
    });
  }
};

exports.myProducts = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const products = await MarketplaceProduct.find({
      merchant: userId,
    })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({
      success: true,
      count: products.length,
      products: products.map((product) => serializeProduct(product, true)),
    });
  } catch (error) {
    console.error("MARKETPLACE_MY_PRODUCTS_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load your Marketplace products.",
    });
  }
};

exports.updateProduct = async (req, res) => {
  try {
    productReview.assertMerchantFields(req.body || {});
    const userId = getUserId(req);
    const productId = String(req.params.productId || "").trim();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace product ID.",
      });
    }

    const product = await MarketplaceProduct.findOne({
      _id: productId,
      merchant: userId,
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Marketplace product not found for this store.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!activeMerchant(merchant)) {
      return res.status(403).json({
        success: false,
        message: "An active Marketplace seller account is required.",
      });
    }

    const mergedInput = {
      ...product.toObject(),
      ...(req.body || {}),
      imageUrls:
        req.body?.imageUrls ||
        req.body?.images ||
        product.imageUrls ||
        (product.imageUrl ? [product.imageUrl] : []),
      imageUrl:
        req.body?.imageUrl ||
        product.imageUrl ||
        product.imageUrls?.[0] ||
        "",
    };
    const { error, payload } = getProductPayload(mergedInput, {
      requireImage: true,
    });

    if (error) {
      return res.status(400).json({
        success: false,
        message: error,
      });
    }

    const revision = productReview.requireRevision(req.body.expectedRevision);
    if (revision !== (product.reviewRevision || 0))
      throw Object.assign(new Error("Product content changed. Refresh before resubmitting."), { statusCode: 409 });
    const images = await resolveProductImages({ body: req.body, existing: product, userId });
    Object.assign(payload, images);
    const resubmitting = productReview.contentChanged(product.toObject(), payload) || req.body.resubmit === true;
    const filter = { _id: productId, merchant: userId, status: product.status, ...productReview.revisionFilter(revision) };
    // Never write a stale stock snapshot over a concurrent checkout reservation.
    if (!Object.hasOwn(req.body, "stock") || payload.stock === product.stock) delete payload.stock;
    else filter.stock = product.stock;
    const updated = await MarketplaceProduct.findOneAndUpdate(filter, {
      $set: { ...payload, ...(resubmitting && product.status !== "SUSPENDED" ? { status: "PENDING" } : {}) },
      $inc: { __v: 1, ...(resubmitting ? { reviewRevision: 1 } : {}) },
    }, { new: true, runValidators: true });
    if (!updated) throw Object.assign(new Error("Product changed. Refresh before resubmitting."), { statusCode: 409 });

    return res.json({
      success: true,
      message: resubmitting ? "Product changes submitted for review." : "Marketplace product updated successfully.",
      product: serializeProduct(updated, true),
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error("MARKETPLACE_UPDATE_PRODUCT_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update Marketplace product.",
    });
  }
};

exports.deactivateProduct = async (req, res) => {
  try {
    const userId = getUserId(req);
    const productId = String(req.params.productId || "").trim();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(productId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace product ID.",
      });
    }

    const product = await MarketplaceProduct.findOneAndUpdate(
      {
        _id: productId,
        merchant: userId,
      },
      {
        $set: { status: "SUSPENDED" },
      },
      { new: true }
    );

    if (!product) {
      return res.status(404).json({
        success: false,
        message: "Marketplace product not found for this store.",
      });
    }

    return res.json({
      success: true,
      message: "Marketplace product deactivated.",
      product: serializeProduct(product, true),
    });
  } catch (error) {
    console.error("MARKETPLACE_DEACTIVATE_PRODUCT_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to deactivate Marketplace product.",
    });
  }
};

exports.registerMerchant = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const storeName = cleanText(req.body?.storeName, 180);

    if (!storeName) {
      return res.status(400).json({
        success: false,
        message: "Store name is required.",
      });
    }

    const logoUrl = cleanText(req.body?.logoUrl, 2000);

    if (logoUrl && !isSafeImageUrl(logoUrl)) {
      return res.status(400).json({
        success: false,
        message: "Store logo must be a valid image URL.",
      });
    }

    const merchant = await MarketplaceMerchant.findOneAndUpdate(
      { user: userId },
      {
        $set: {
          storeName,
          businessName: cleanText(req.body?.businessName, 180),
          phone: cleanText(req.body?.phone || req.user?.phone, 60),
          email: cleanText(
            req.body?.email || req.user?.email,
            180
          ).toLowerCase(),
          state: cleanText(req.body?.state, 120),
          lga: cleanText(req.body?.lga, 120),
          address: cleanText(
            req.body?.businessAddress || req.body?.address,
            500
          ),
          description: cleanText(
            req.body?.storeDescription || req.body?.description,
            2000
          ),
          logoUrl,
            // Branch ownership is an authenticated-user attribute, never a
            // merchant-registration payload field.
            branchId: req.user?.branchId || null,
        },
        $setOnInsert: {
          user: userId,
          status: "PENDING",
          verified: false,
        },
      },
      {
        new: true,
        upsert: true,
        runValidators: true,
      }
    );

    return res.json({
      success: true,
      message: merchant.status === "PENDING"
        ? "Marketplace seller profile submitted for review."
        : "Marketplace seller profile saved successfully.",
      merchant,
    });
  } catch (error) {
    console.error("MARKETPLACE_REGISTER_MERCHANT_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to save Marketplace seller profile.",
    });
  }
};

exports.myMerchantProfile = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    return res.json({
      success: true,
      merchant: merchant || null,
    });
  } catch (error) {
    console.error("MARKETPLACE_MY_MERCHANT_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace seller profile.",
    });
  }
};

exports.sellerDashboard = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!merchant) {
      return res.json({
        success: true,
        merchant: null,
        metrics: {
          totalProducts: 0,
          activeProducts: 0,
          totalOrders: 0,
          pendingOrders: 0,
          completedOrders: 0,
          salesTotal: 0,
        },
      });
    }

    const [totalProducts, activeProducts, orders] = await Promise.all([
      MarketplaceProduct.countDocuments({ merchant: userId }),
      MarketplaceProduct.countDocuments({
        merchant: userId,
        status: "ACTIVE",
      }),
      MarketplaceOrder.find({
        "items.merchant": userId,
      })
        .select("items orderStatus paymentStatus")
        .lean(),
    ]);

    const ownOrderTotal = (order) =>
      (order.items || [])
        .filter(
          (item) =>
            String(item.merchant) === String(userId)
        )
        .reduce(
          (sum, item) => sum + Number(item.lineTotal || 0),
          0
        );

    const metrics = {
      totalProducts,
      activeProducts,
      totalOrders: orders.length,
      pendingOrders: orders.filter((order) =>
        ["PAID", "ACCEPTED", "PROCESSING", "READY", "SHIPPED"].includes(
          order.orderStatus
        )
      ).length,
      completedOrders: orders.filter(
        (order) => order.orderStatus === "DELIVERED"
      ).length,
      salesTotal: orders
        .filter(
          (order) =>
            ["PAID", "ACCEPTED", "PROCESSING", "READY", "SHIPPED", "DELIVERED"].includes(
              order.orderStatus
            ) && order.paymentStatus === "PAID"
        )
        .reduce((sum, order) => sum + ownOrderTotal(order), 0),
    };

    return res.json({
      success: true,
      merchant,
      metrics: {
        ...metrics,
        salesTotal: toMoney(metrics.salesTotal) || 0,
      },
    });
  } catch (error) {
    console.error("MARKETPLACE_SELLER_DASHBOARD_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace seller dashboard.",
    });
  }
};

exports.uploadProductImage = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!activeMerchant(merchant)) {
      return res.status(403).json({
        success: false,
        message: "An active Marketplace seller account is required to upload product photos.",
      });
    }

    if (!req.file?.buffer) {
      return res.status(400).json({
        success: false,
        message: "Select a JPEG, PNG, or WebP product photo.",
      });
    }

    if (req.file.buffer.length > MAX_MARKETPLACE_IMAGE_BYTES) {
      return res.status(413).json({
        success: false,
        code: "IMAGE_TOO_LARGE",
        message: "Marketplace product photos must be 5 MB or smaller.",
      });
    }

    const mimeType = getMarketplaceImageMimeType(req.file);

    if (
      !SUPPORTED_MARKETPLACE_IMAGE_TYPES.has(mimeType) ||
      !hasSupportedMarketplaceImageSignature(req.file.buffer, mimeType)
    ) {
      return res.status(400).json({
        success: false,
        code: "UNSUPPORTED_IMAGE",
        message: "Marketplace product photos must be valid JPEG, PNG, or WebP images.",
      });
    }

    const result = await uploadMarketplaceProductImage({
      buffer: req.file.buffer,
      userId,
    });
    const image = confirmedImage(result, userId);
    const uploadToken = imageReceipt(image, userId);

    return res.status(201).json({
      success: true,
      message: "Product photo uploaded successfully.",
      imageUrl: image.url,
      assetId: image.publicId,
      width: image.width,
      height: image.height,
      bytes: image.bytes,
      format: image.format,
      uploadToken,
    });
  } catch (error) {
    console.error("MARKETPLACE_PRODUCT_IMAGE_UPLOAD_ERROR", { code: error?.code || "UPLOAD_FAILED" });
    return res.status(error.statusCode || (error?.code === "STORAGE_UNAVAILABLE" ? 503 : 500)).json({
      success: false,
      code:
        error?.code === "STORAGE_UNAVAILABLE"
          ? "STORAGE_UNAVAILABLE"
          : "MARKETPLACE_IMAGE_UPLOAD_FAILED",
      message:
        error?.code === "STORAGE_UNAVAILABLE"
          ? "Marketplace image storage is temporarily unavailable. Please try again later."
          : "Unable to upload the product photo. Please retry.",
    });
  }
};

exports.createOrder = async (req, res) => {
  const userId = getUserId(req);
  const idempotencyKey = getIdempotencyKey(req);

  try {
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!idempotencyKey) {
      return res.status(400).json({
        success: false,
        code: "IDEMPOTENCY_KEY_REQUIRED",
        message:
          "A checkout idempotency key is required. Please try checkout again.",
      });
    }

    const existing = await MarketplaceOrder.findOne({
      buyer: userId,
      idempotencyKey,
    }).lean();

    if (existing) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "This Marketplace checkout was already completed.",
        order: existing,
      });
    }

    const paymentMethod = cleanText(
      req.body?.paymentMethod || "WALLET",
      40
    ).toUpperCase();

    if (paymentMethod !== "WALLET") {
      return res.status(400).json({
        success: false,
        message:
          "ServicePay Wallet is currently the only Marketplace payment method.",
      });
    }

    const customerName = cleanText(req.body?.customerName, 180);
    const customerPhone = cleanText(req.body?.customerPhone, 60);
    const deliveryAddress = cleanText(
      req.body?.deliveryAddress,
      500
    );
    const state = cleanText(req.body?.state, 120);
    const lga = cleanText(req.body?.lga, 120);
    const deliveryNote = cleanText(req.body?.deliveryNote, 1000);
    const fulfillmentMethod = req.body?.fulfillmentMethod == null
      ? undefined : cleanText(req.body.fulfillmentMethod, 30).toUpperCase();
    if (fulfillmentMethod !== undefined && !["PICKUP", "DELIVERY"].includes(fulfillmentMethod)) {
      return res.status(400).json({ success: false, message: "Choose pickup or delivery." });
    }
    if (fulfillmentMethod &&
        (typeof req.body.expectedTotalAmount !== "number" || !Number.isFinite(req.body.expectedTotalAmount))) {
      return res.status(400).json({ success: false, code: "CHECKOUT_TOTAL_REQUIRED", message: "Review and confirm the checkout total before paying." });
    }
    const cart = normalizeCartItems(req.body?.items);

    if (cart.error) {
      return res.status(400).json({
        success: false,
        message: cart.error,
      });
    }

    if (!customerName || !customerPhone ||
        (fulfillmentMethod !== "PICKUP" && (!deliveryAddress || !state || !lga))) {
      return res.status(400).json({
        success: false,
        message:
          "Customer name, phone, delivery address, state, and LGA are required.",
      });
    }

    // PIN admission persists its own attempt reservation independently of the
    // business transaction. Complete it before opening the checkout snapshot
    // so the subsequent wallet debit does not conflict with that reservation.
    await authorizeTransaction({
      userId,
      body: req.body,
      operation: "MARKETPLACE_ORDER",
      idempotencyKey: req.get?.("Idempotency-Key") || req.body?.idempotencyKey,
    });

    const session = await mongoose.startSession();
    let createdOrder = null;
    let duplicateOrder = null;

    try {
      await session.withTransaction(async () => {
        const duplicate = await MarketplaceOrder.findOne({
          buyer: userId,
          idempotencyKey,
        }).session(session);

        if (duplicate) {
          duplicateOrder = duplicate;
          return;
        }

        const buyer = await User.findById(userId).session(session);

        if (!buyer || String(buyer.status || "").toUpperCase() !== "ACTIVE") {
          throw Object.assign(
            new Error("Your account is not active."),
            { statusCode: 403 }
          );
        }

        const orderItems = [];
        let subtotal = 0;
        let storeOwnerId = "";
        const policy = await marketplacePolicy.readPolicy(session);
        if (policy.enabled) await marketplacePolicy.requirePolicyStorage();
        if (!fulfillmentMethod && policy.deliveryEnabled && policy.deliveryFee > 0) {
          throw marketplaceError("Update ServicePay to review and choose pickup or delivery before paying.", 409, "MARKETPLACE_CHECKOUT_UPDATE_REQUIRED");
        }
        if (fulfillmentMethod === "DELIVERY" && !policy.deliveryEnabled) {
          throw marketplaceError("Marketplace delivery pricing is not configured. Choose pickup.", 409, "MARKETPLACE_DELIVERY_UNAVAILABLE");
        }
        if (policy.deliveryEnabled && policy.deliveryFee > 0 && policy.deliveryFeeRecipient !== "MERCHANT") {
          throw marketplaceError("Paid Marketplace delivery requires an approved fee recipient.", 409, "MARKETPLACE_DELIVERY_ALLOCATION_REQUIRED");
        }

        const sortedCart = [...cart.items].sort((left, right) =>
          left.productId.localeCompare(right.productId)
        );

        for (const requested of sortedCart) {
          const product = await MarketplaceProduct.findById(
            requested.productId
          ).session(session);

          if (
            !product ||
            product.status !== "ACTIVE"
          ) {
            throw Object.assign(
              new Error(
                "One of the Marketplace products is no longer available."
              ),
              { statusCode: 409 }
            );
          }

          if (String(product.merchant) === String(userId)) {
            throw Object.assign(
              new Error(
                "You cannot purchase a product from your own store."
              ),
              { statusCode: 400 }
            );
          }

          const seller = await getMerchantForUser(
            product.merchant,
            session
          );

          if (!activeMerchant(seller)) {
            throw Object.assign(
              new Error(
                "One of the Marketplace stores is currently unavailable."
              ),
              { statusCode: 409 }
            );
          }

          const unitPrice = toMoney(product.price);

          if (!unitPrice || unitPrice <= 0) {
            throw Object.assign(
              new Error(
                "One of the Marketplace products has an invalid price."
              ),
              { statusCode: 409 }
            );
          }

          const updatedProduct =
            await MarketplaceProduct.findOneAndUpdate(
              {
                _id: product._id,
                status: "ACTIVE",
                stock: { $gte: requested.quantity },
              },
              {
                $inc: {
                  stock: -requested.quantity,
                },
              },
              {
                new: true,
                session,
              }
            );

          if (!updatedProduct) {
            throw Object.assign(
              new Error(
                `${product.title} no longer has enough stock available.`
              ),
              { statusCode: 409 }
            );
          }

          if (!storeOwnerId) {
            storeOwnerId = String(product.merchant);
          } else if (storeOwnerId !== String(product.merchant)) {
            throw Object.assign(
              new Error(
                "Please place separate checkouts for products from different stores."
              ),
              { statusCode: 400 }
            );
          }

          const lineTotal = toMoney(
            unitPrice * requested.quantity
          );

          subtotal = toMoney(subtotal + lineTotal);
          orderItems.push({
            product: product._id,
            merchant: product.merchant,
            title: product.title,
            category: product.category,
            imageUrl:
              product.imageUrl ||
              product.imageUrls?.[0] ||
              "",
            unitPrice,
            quantity: requested.quantity,
            lineTotal,
          });
        }

        const deliveryFee = fulfillmentMethod === "PICKUP" || !policy.deliveryEnabled
          ? 0 : policy.deliveryFee;
        marketplacePolicy.moneyKobo(deliveryFee);
        const commissionSnapshot = marketplacePolicy.commissionSnapshot(policy, orderItems);
        const totalAmount = toMoney(subtotal + deliveryFee);
        if (req.body?.expectedTotalAmount != null &&
            req.body.expectedTotalAmount !== totalAmount) {
          throw marketplaceError("Marketplace pricing changed. Review the updated checkout total before paying.", 409, "MARKETPLACE_PRICE_CHANGED");
        }

        if (!totalAmount || totalAmount <= 0) {
          throw Object.assign(
            new Error("Invalid Marketplace order amount."),
            { statusCode: 400 }
          );
        }

        const openingBalance = toMoney(buyer.walletBalance || 0);

        if (openingBalance < totalAmount) {
          throw Object.assign(
            new Error(
              "Insufficient wallet balance for this Marketplace order."
            ),
            { statusCode: 400, code: "INSUFFICIENT_WALLET_BALANCE" }
          );
        }

        const orderReference = generateOrderReference();
        const debitedBuyer = await User.findOneAndUpdate(
          {
            _id: buyer._id,
            status: "ACTIVE",
            walletBalance: { $gte: totalAmount },
          },
          {
            $inc: {
              walletBalance: -totalAmount,
            },
          },
          {
            new: true,
            session,
          }
        );

        if (!debitedBuyer) {
          throw Object.assign(
            new Error(
              "Insufficient wallet balance for this Marketplace order."
            ),
            { statusCode: 400, code: "INSUFFICIENT_WALLET_BALANCE" }
          );
        }

        // Claim the wallet document before creating dependent records. Keeping
        // this conditional debit first avoids a stale buyer snapshot turning
        // concurrent checkout work into a prolonged transaction WriteConflict.
        const transactionDocs = await Transaction.create(
          [
            {
              reference: orderReference,
              customerId: buyer._id,
              serviceType: "MARKETPLACE",
              provider: "SERVICEPAY_WALLET",
              amount: totalAmount,
              status: "SUCCESSFUL",
              providerResponse: {
                marketplace: true,
                idempotencyKey,
              },
              branchId: buyer.branchId || null,
            },
          ],
          { session }
        );
        const transaction = transactionDocs[0];

        const ledger = await postDebit({
          userId: buyer._id,
          amount: totalAmount,
          openingBalance,
          closingBalance: toMoney(debitedBuyer.walletBalance),
          service: "MARKETPLACE",
          reference: orderReference,
          idempotencyKey: `${idempotencyKey}:wallet-debit`,
          transactionId: transaction._id,
          narration: `Marketplace wallet payment for ${orderReference}`,
          metadata: {
            marketplace: true,
            itemCount: orderItems.length,
          },
          session,
        });

        const orderDocs = await MarketplaceOrder.create(
          [
            {
              orderReference,
              buyer: buyer._id,
              branchId: buyer.branchId || null,
              items: orderItems,
              customerName,
              customerPhone,
              deliveryAddress,
              state,
              lga,
              deliveryNote,
              ...(fulfillmentMethod ? { fulfillmentMethod } : {}),
              ...(deliveryFee > 0 ? {
                deliveryFundsStatus: "HELD", deliveryFeeRecipient: storeOwnerId,
              } : {}),
              ...(commissionSnapshot ? {
                commissionSnapshot,
                commissionAmount: commissionSnapshot.amountKobo / 100,
                merchantNetAmount: commissionSnapshot.merchantNetKobo / 100,
              } : {}),
              subtotal,
              deliveryFee,
              totalAmount,
              paymentMethod: "WALLET",
              paymentStatus: "PAID",
              orderStatus: "PAID",
              fundsStatus: "HELD",
              idempotencyKey,
              transaction: transaction._id,
              ledgerEntry: ledger.entry._id,
              paymentReference: orderReference,
              paidAt: new Date(),
              statusHistory: [
                {
                  status: "PAID",
                  changedBy: buyer._id,
                  changedAt: new Date(),
                  note: "Wallet payment confirmed.",
                },
              ],
            },
          ],
          { session }
        );

        createdOrder = orderDocs[0];
        await marketplacePolicy.appendCommission(createdOrder, "RESERVED", session);
        await createInAppNotification({
          userId: storeOwnerId, type: "MARKETPLACE", title: "New Marketplace order",
          message: "A new paid order is ready for your review.",
          referenceType: "MARKETPLACE_ORDER", referenceId: createdOrder._id,
          reference: orderReference, relatedStatus: "PAID",
          dedupeKey: `marketplace:${createdOrder._id}:merchant-new-order`,
        }, { session });
      });
    } finally {
      await session.endSession();
    }

    if (duplicateOrder) {
      return res.status(200).json({
        success: true,
        duplicate: true,
        message: "This Marketplace checkout was already completed.",
        order: duplicateOrder,
      });
    }

    return res.status(201).json({
      success: true,
      message: "Marketplace order paid successfully.",
      order: createdOrder,
    });
  } catch (error) {
    if (error?.code === 11000 && idempotencyKey && userId) {
      const existing = await MarketplaceOrder.findOne({
        buyer: userId,
        idempotencyKey,
      }).lean();

      if (existing) {
        return res.status(200).json({
          success: true,
          duplicate: true,
          message: "This Marketplace checkout was already completed.",
          order: existing,
        });
      }
    }

    console.error("MARKETPLACE_CREATE_ORDER_ERROR", error);
    return res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code,
      message:
        error?.statusCode && error?.message
          ? error.message
          : "Unable to create Marketplace order.",
    });
  }
};

exports.myOrders = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const orders = await MarketplaceOrder.find({
      buyer: userId,
    })
      .sort({ createdAt: -1 })
      .lean();

    return res.json({
      success: true,
      count: orders.length,
      orders,
    });
  } catch (error) {
    console.error("MARKETPLACE_MY_ORDERS_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load your Marketplace orders.",
    });
  }
};

exports.getOrder = async (req, res) => {
  try {
    const userId = getUserId(req);
    const orderId = String(req.params.orderId || "").trim();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace order ID.",
      });
    }

    const order = await MarketplaceOrder.findOne({
      _id: orderId,
      buyer: userId,
    }).lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Marketplace order not found.",
      });
    }

    return res.json({
      success: true,
      order,
    });
  } catch (error) {
    console.error("MARKETPLACE_GET_ORDER_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace order.",
    });
  }
};

exports.confirmOrderDelivery = async (req, res) => {
  const userId = getUserId(req);
  const orderId = String(req.params?.orderId || "").trim();

  try {
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace order ID.",
      });
    }

    const session = await mongoose.startSession();
    let settledOrder = null;
    let duplicate = false;

    try {
      await session.withTransaction(async () => {
        const order = await MarketplaceOrder.findOne({
          _id: orderId,
          buyer: userId,
        }).session(session);

        if (!order) {
          throw marketplaceError("Marketplace order not found.", 404);
        }

        if (
          order.orderStatus === "DELIVERED" &&
          order.fundsStatus === "SETTLED"
        ) {
          settledOrder = order;
          duplicate = true;
          return;
        }

        if (
          order.paymentStatus !== "PAID" ||
          order.fundsStatus !== "HELD" ||
          !order.transaction ||
          !order.ledgerEntry
        ) {
          throw marketplaceError(
            "This Marketplace order is not eligible for automatic settlement.",
            409,
            "ORDER_NOT_SETTLEABLE"
          );
        }

        const readyStatuses = order.fulfillmentMethod === "PICKUP"
          ? ["READY"] : ["SHIPPED", "OUT_FOR_DELIVERY"];
        if (!readyStatuses.includes(order.orderStatus)) {
          throw marketplaceError(
            "You can confirm delivery after the seller marks this order as shipped.",
            409,
            "DELIVERY_NOT_READY"
          );
        }

        const sellerId = getSingleMerchantId(order);

        if (!sellerId) {
          throw marketplaceError(
            "This order requires support review before settlement.",
            409,
            "MULTI_SELLER_SETTLEMENT_BLOCKED"
          );
        }

        const seller = await User.findById(sellerId).session(session);

        if (!seller) {
          throw marketplaceError(
            "The Marketplace seller account is unavailable for settlement.",
            409,
            "SELLER_UNAVAILABLE"
          );
        }

        const settlementAmount = order.commissionSnapshot
          ? order.commissionSnapshot.merchantNetKobo / 100 : toMoney(order.subtotal);
        const deliveryFee = toMoney(order.deliveryFee || 0);
        const totalAmount = toMoney(order.totalAmount);

        if (
          settlementAmount === null ||
          settlementAmount < 0 ||
          deliveryFee === null ||
          totalAmount === null
        ) {
          throw marketplaceError(
            "This order has an invalid settlement amount.",
            409,
            "INVALID_SETTLEMENT_AMOUNT"
          );
        }

        const commissionAmount = order.commissionSnapshot
          ? order.commissionSnapshot.amountKobo / 100 : 0;
        if (toMoney(settlementAmount + commissionAmount + deliveryFee) !== totalAmount ||
            (deliveryFee !== 0 && (
              order.deliveryFundsStatus !== "HELD" ||
              String(order.deliveryFeeRecipient || "") !== String(seller._id)
            ))) {
          throw marketplaceError(
            "This Marketplace order requires support review before delivery settlement because its delivery fee has no configured allocation.",
            409,
            "DELIVERY_FEE_SETTLEMENT_BLOCKED"
          );
        }
        await verifyOriginalMarketplacePayment(order, session);

        // The buyer's receipt confirmation releases both product net and the
        // separately snapshotted merchant-managed delivery charge atomically.
        await marketplacePolicy.appendCommission(order, "EARNED", session);
        const openingBalance = toMoney(seller.walletBalance || 0);
        const totalSellerCredit = toMoney(settlementAmount + deliveryFee);
        const creditedSeller = totalSellerCredit > 0 ? await User.findByIdAndUpdate(
          seller._id,
          { $inc: { walletBalance: totalSellerCredit } },
          { new: true, session }
        ) : seller;

        if (!creditedSeller) {
          throw marketplaceError(
            "The Marketplace seller account is unavailable for settlement.",
            409,
            "SELLER_UNAVAILABLE"
          );
        }

        const ledger = settlementAmount > 0 ? await postCredit({
          userId: seller._id,
          amount: settlementAmount,
          openingBalance,
          closingBalance: toMoney(openingBalance + settlementAmount),
          service: "MARKETPLACE_SETTLEMENT",
          reference: order.orderReference,
          idempotencyKey: `marketplace:${order._id}:seller-settlement:${seller._id}`,
          transactionId: order.transaction,
          relatedUser: order.buyer,
          narration: `Marketplace delivery settlement for ${order.orderReference}`,
          metadata: {
            marketplace: true,
            orderId: String(order._id),
            settlementType: "BUYER_CONFIRMED_DELIVERY",
          },
          session,
        }) : null;
        const deliveryLedger = deliveryFee > 0 ? await postCredit({
          userId: seller._id, amount: deliveryFee,
          openingBalance: toMoney(openingBalance + settlementAmount),
          closingBalance: toMoney(creditedSeller.walletBalance),
          service: "MARKETPLACE_DELIVERY_SETTLEMENT",
          reference: order.orderReference,
          idempotencyKey: `marketplace:${order._id}:delivery-settlement:${seller._id}`,
          transactionId: order.transaction, relatedUser: order.buyer,
          narration: `Buyer-confirmed merchant delivery for ${order.orderReference}`,
          metadata: { marketplace: true, orderId: String(order._id), allocation: "MERCHANT" },
          session,
        }) : null;

        const now = new Date();
        order.orderStatus = "DELIVERED";
        order.fundsStatus = "SETTLED";
        order.settlementLedgerEntry = ledger?.entry?._id || null;
        if (deliveryLedger) {
          order.deliveryFundsStatus = "SETTLED";
          order.deliverySettlementLedgerEntry = deliveryLedger.entry._id;
        }
        order.deliveryConfirmedBy = userId;
        order.deliveryConfirmedAt = now;
        order.deliveredAt = now;
        order.settledAt = now;
        order.statusHistory.push({
          status: "DELIVERED",
          changedBy: userId,
          changedAt: now,
          note: "Delivery confirmed by the buyer; seller settlement posted.",
        });
        await order.save({ session });
        await enqueueReferralRewardEvent({
          referredCustomerId: order.buyer,
          sourceType: "MARKETPLACE",
          sourceId: order._id,
          reversal: require("../services/referralEvents.plugin").isReversal(order),
          session,
        });
        settledOrder = order;
      });
    } finally {
      await session.endSession();
    }

    if (settledOrder?.buyer) {
      try {
        await reconcileReferralReward({
          referredCustomerId: settledOrder.buyer,
          sourceType: "MARKETPLACE",
          sourceId: settledOrder._id,
        });
      } catch (error) {
        console.error("MARKETPLACE_REFERRAL_REWARD_ERROR:", error.message);
      }
    }

    return res.json({
      success: true,
      duplicate,
      message: duplicate
        ? "This Marketplace order was already settled."
        : "Delivery confirmed and seller payment released.",
      order: settledOrder,
    });
  } catch (error) {
    console.error("MARKETPLACE_DELIVERY_SETTLEMENT_ERROR", error);
    return res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code,
      message:
        error?.statusCode && error?.message
          ? error.message
          : "Unable to confirm Marketplace delivery.",
    });
  }
};

const refundHeldOrder = async (req, res, { sellerInitiated = false } = {}) => {
  const userId = getUserId(req);
  const orderId = String(req.params?.orderId || "").trim();

  try {
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace order ID.",
      });
    }

    const session = await mongoose.startSession();
    let refundedOrder = null;
    let duplicate = false;

    try {
      await session.withTransaction(async () => {
        const order = await MarketplaceOrder.findOne({
          _id: orderId,
          ...(sellerInitiated ? { "items.merchant": userId } : { buyer: userId }),
        }).session(session);

        if (!order) {
          throw marketplaceError("Marketplace order not found.", 404);
        }
        if (sellerInitiated) {
          const merchant = await getMerchantForUser(userId, session);
          if (!activeMerchant(merchant) || getSingleMerchantId(order) !== String(userId)) {
            throw marketplaceError("Only the active seller of this order can reject it.", 403);
          }
          if (cleanText(req.body?.reason, 1000).length < 5) {
            throw marketplaceError("A rejection reason of at least five characters is required.", 400);
          }
        }

        if (
          order.orderStatus === "REFUNDED" &&
          order.fundsStatus === "REFUNDED"
        ) {
          refundedOrder = order;
          duplicate = true;
          return;
        }

        if (
          order.orderStatus !== "PAID" ||
          order.paymentStatus !== "PAID" ||
          order.fundsStatus !== "HELD" ||
          !order.transaction ||
          !order.ledgerEntry
        ) {
          throw marketplaceError(
            "Only paid Marketplace orders that have not been accepted can be cancelled and refunded automatically.",
            409,
            "ORDER_NOT_REFUNDABLE"
          );
        }

        const buyer = await User.findById(order.buyer).session(session);

        if (!buyer || String(buyer.status || "").toUpperCase() !== "ACTIVE") {
          throw marketplaceError("Your account is not active.", 403);
        }

        const refundAmount = toMoney(order.totalAmount);

        if (!refundAmount || refundAmount <= 0) {
          throw marketplaceError(
            "This Marketplace order has an invalid refund amount.",
            409,
            "INVALID_REFUND_AMOUNT"
          );
        }
        await verifyOriginalMarketplacePayment(order, session);

        const openingBalance = toMoney(buyer.walletBalance || 0);
        const creditedBuyer = await User.findByIdAndUpdate(
          buyer._id,
          { $inc: { walletBalance: refundAmount } },
          { new: true, session }
        );

        const ledger = await postCredit({
          userId: buyer._id,
          amount: refundAmount,
          openingBalance,
          closingBalance: toMoney(creditedBuyer.walletBalance),
          service: "MARKETPLACE_REFUND",
          reference: order.orderReference,
          idempotencyKey: `marketplace:${order._id}:buyer-refund`,
          transactionId: order.transaction,
          narration: `Marketplace refund for ${order.orderReference}`,
          metadata: {
            marketplace: true,
            orderId: String(order._id),
            refundType: sellerInitiated ? "SELLER_REJECTED_BEFORE_ACCEPTANCE" : "BUYER_CANCELLED_BEFORE_ACCEPTANCE",
          },
          session,
        });

        await restoreOrderStock(order, session);
        await Transaction.updateOne(
          { _id: order.transaction },
          { $set: { status: "REFUNDED" } },
          { session }
        );

        const now = new Date();
        order.orderStatus = "REFUNDED";
        await marketplacePolicy.appendCommission(order, "REVERSED", session);
        if (order.deliveryFundsStatus === "HELD") order.deliveryFundsStatus = "REFUNDED";
        order.paymentStatus = "REFUNDED";
        order.fundsStatus = "REFUNDED";
        order.refundLedgerEntry = ledger.entry._id;
        order.refundedAt = now;
        order.cancelledAt = now;
        order.statusHistory.push({
          status: "REFUNDED",
          changedBy: userId,
          changedAt: now,
          note: sellerInitiated
            ? `Rejected by the seller before acceptance; wallet payment refunded. ${cleanText(req.body.reason, 1000)}`
            : "Cancelled by the buyer before seller acceptance; wallet payment refunded.",
        });
        await order.save({ session });
        await enqueueReferralRewardEvent({
          referredCustomerId: order.buyer,
          sourceType: "MARKETPLACE",
          sourceId: order._id,
          reversal: require("../services/referralEvents.plugin").isReversal(order),
          session,
        });
        refundedOrder = order;
      });
    } finally {
      await session.endSession();
    }

    if (refundedOrder?.buyer) {
      await reconcileReferralReward({
        referredCustomerId: refundedOrder.buyer,
        sourceType: "MARKETPLACE",
        sourceId: refundedOrder._id,
      });
    }

    return res.json({
      success: true,
      duplicate,
      message: duplicate
        ? "This Marketplace order was already refunded."
        : "Marketplace order cancelled and wallet payment refunded.",
      order: refundedOrder,
    });
  } catch (error) {
    console.error("MARKETPLACE_REFUND_ERROR", error);
    return res.status(error?.statusCode || 500).json({
      success: false,
      code: error?.code,
      message:
        error?.statusCode && error?.message
          ? error.message
          : "Unable to refund this Marketplace order.",
    });
  }
};
exports.cancelMyOrder = (req, res) => refundHeldOrder(req, res);
exports.rejectSellerOrder = (req, res) => refundHeldOrder(req, res, { sellerInitiated: true });

exports.mySellerOrders = async (req, res) => {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!merchant) {
      return res.json({
        success: true,
        orders: [],
        count: 0,
        message: "Create your Marketplace seller account to view store orders.",
      });
    }

    const orders = await MarketplaceOrder.find({
      "items.merchant": userId,
    })
      .populate("buyer", "fullName phone email")
      .sort({ createdAt: -1 })
      .lean();

    const ownOrders = orders.map((order) => {
      const items = (order.items || []).filter(
        (item) => String(item.merchant) === String(userId)
      );
      const sellerSubtotal = toMoney(
        items.reduce(
          (sum, item) => sum + Number(item.lineTotal || 0),
          0
        )
      );

      return {
        ...order,
        items,
        sellerSubtotal,
        store: {
          id: merchant._id,
          storeName: merchant.storeName,
        },
      };
    });

    return res.json({
      success: true,
      orders: ownOrders,
      data: ownOrders,
      count: ownOrders.length,
    });
  } catch (error) {
    console.error("MARKETPLACE_SELLER_ORDERS_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to load Marketplace seller orders.",
    });
  }
};

exports.updateSellerOrderStatus = async (req, res) => {
  try {
    const userId = getUserId(req);
    const orderId = String(req.params.orderId || "").trim();
    const requestedStatus = cleanText(
      req.body?.status || req.body?.orderStatus,
      40
    ).toUpperCase();

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    if (!mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid Marketplace order ID.",
      });
    }

    const merchant = await getMerchantForUser(userId);

    if (!activeMerchant(merchant)) {
      return res.status(403).json({
        success: false,
        message: "An active Marketplace seller account is required.",
      });
    }

    const order = await MarketplaceOrder.findOne({
      _id: orderId,
      "items.merchant": userId,
    }).lean();

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Marketplace order not found for this store.",
      });
    }

    const currentStatus = String(order.orderStatus || "").toUpperCase();
    if (order.fulfillmentMethod === "PICKUP" && requestedStatus === "SHIPPED") {
      return res.status(409).json({ success: false, message: "Pickup orders remain READY until the customer confirms collection." });
    }
    const isLegacyStatus =
      Object.prototype.hasOwnProperty.call(
        LEGACY_PAID_SELLER_TRANSITIONS,
        currentStatus
      );
    const permittedNextStatuses =
      SELLER_ORDER_TRANSITIONS[currentStatus] ||
      LEGACY_PAID_SELLER_TRANSITIONS[currentStatus] ||
      [];

    if (!permittedNextStatuses.includes(requestedStatus)) {
      return res.status(409).json({
        success: false,
        message: `This order cannot move from ${currentStatus || "its current status"} to ${requestedStatus || "that status"}.`,
      });
    }

    if (isLegacyStatus && order.paymentStatus !== "PAID") {
      return res.status(409).json({
        success: false,
        message:
          "Only legacy Marketplace orders with confirmed payment can enter fulfillment.",
      });
    }

    const updatedOrder = await MarketplaceOrder.findOneAndUpdate(
      {
        _id: orderId,
        "items.merchant": userId,
        orderStatus: currentStatus,
        paymentStatus: "PAID",
        fundsStatus: { $in: ["HELD", null] },
      },
      {
        $set: {
          orderStatus: requestedStatus,
          fundsStatus: "HELD",
        },
        $push: {
          statusHistory: {
            status: requestedStatus,
            changedBy: userId,
            changedAt: new Date(),
            note: isLegacyStatus
              ? `Legacy status ${currentStatus} moved into the controlled fulfillment workflow.`
              : "Updated by the seller.",
          },
        },
      },
      {
        new: true,
        runValidators: true,
      }
    );

    if (!updatedOrder) {
      return res.status(409).json({
        success: false,
        message:
          "This Marketplace order changed before the update could be applied. Refresh and try again.",
      });
    }

    return res.json({
      success: true,
      message: "Marketplace order status updated successfully.",
      order: updatedOrder,
    });
  } catch (error) {
    console.error("MARKETPLACE_SELLER_STATUS_ERROR", error);
    return res.status(500).json({
      success: false,
      message: "Unable to update Marketplace order.",
    });
  }
};

module.exports.PRODUCT_STATUSES = PRODUCT_STATUSES;
module.exports.SELLER_ORDER_TRANSITIONS = SELLER_ORDER_TRANSITIONS;
module.exports.LEGACY_PAID_SELLER_TRANSITIONS =
  LEGACY_PAID_SELLER_TRANSITIONS;

exports.listShops = async (req, res) => {
  try {
    const filter = { status: "ACTIVE" };
    const q = cleanText(req.query.q, 120).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (q) filter.storeName = { $regex: q, $options: "i" };
    if (req.query.state) filter.state = cleanText(req.query.state, 120);
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const limit = Math.min(50, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
    const [shops, total] = await Promise.all([
      MarketplaceMerchant.find(filter).select("storeName businessName description logoUrl state lga verified")
        .sort({ storeName: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      MarketplaceMerchant.countDocuments(filter),
    ]);
    return res.json({ success: true, shops, pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) } });
  } catch (_) {
    return res.status(500).json({ success: false, message: "Marketplace shops could not be loaded." });
  }
};
exports.getShop = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid shop ID." });
    const shop = await MarketplaceMerchant.findOne({ _id: req.params.id, status: "ACTIVE" })
      .select("user storeName businessName description logoUrl state lga verified").lean();
    if (!shop) return res.status(404).json({ success: false, message: "Shop not found." });
    const products = await MarketplaceProduct.find({ merchant: shop.user, status: "ACTIVE" })
      .sort({ createdAt: -1 }).limit(100).lean();
    delete shop.user;
    return res.json({ success: true, shop, products: products.map(serializeProduct), limit: 100 });
  } catch (_) {
    return res.status(500).json({ success: false, message: "Marketplace shop could not be loaded." });
  }
};
exports.sellerReports = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });
    const merchant = await getMerchantForUser(userId);
    if (!merchant) return res.status(404).json({ success: false, message: "Marketplace seller profile not found." });
    const reporting = require("../services/marketplaceReporting.service");
    const dates = reporting.period(req.query);
    const merchantId = new mongoose.Types.ObjectId(String(userId));
    const [summary, settlements] = await Promise.all([
      reporting.merchantSummary(merchantId, dates),
      require("../models/ledgerEntry.model").find({
        user: userId, service: { $in: ["MARKETPLACE_SETTLEMENT", "MARKETPLACE_DELIVERY_SETTLEMENT"] }, ...dates,
      }).select("amount reference createdAt service").sort({ createdAt: -1 }).limit(100).lean(),
    ]);
    return res.json({ success: true, summary, settlements, settlementLimit: 100,
      payoutHistory: { available: false, message: "Marketplace-specific external payouts are not configured; wallet settlement entries are shown." },
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({ success: false,
      message: error.statusCode ? error.message : "Marketplace reports could not be loaded." });
  }
};