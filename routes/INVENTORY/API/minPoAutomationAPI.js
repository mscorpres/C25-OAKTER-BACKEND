const express = require("express");
const moment = require("moment-timezone");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const router = express.Router();
const {
  invtDB,
  invtC25DB,
  invtOakterDB,
  otherDB,
  otherC25DB,
} = require("../../../config/db/connection");

const hasConfiguredC25InventoryDb = Boolean(
  invtC25DB && invtC25DB.config.database,
);
if (!hasConfiguredC25InventoryDb) {
  console.warn(
    "MIN PO API C25 database is not configured; using the primary inventory connection for C25 sites.",
  );
}

const getInventoryDbForSite = (site) => {
  const normalizedSite = String(site || "").trim().toUpperCase();
  if (normalizedSite === "BROAKTRC25" || normalizedSite.includes("C25")) {
    return hasConfiguredC25InventoryDb ? invtC25DB : invtDB;
  }
  if (normalizedSite.includes("ALWAR") || normalizedSite.includes("OAKTER")) {
    return invtOakterDB;
  }
  return invtDB;
};

const findPoBranchesAcrossDatabases = async (poNumber) => {
  const databases = Array.from(
    new Set(
      [invtDB, invtC25DB, invtOakterDB].filter(
        (database) => database && database.config.database,
      ),
    ),
  );
  const branches = [];
  for (const database of databases) {
    const rows = await database.query(
      `SELECT DISTINCT company_branch
       FROM po_purchase_req
       WHERE po_transaction = :poNumber
       LIMIT 20`,
      {
        replacements: { poNumber: String(poNumber || "") },
        type: database.QueryTypes.SELECT,
      },
    );
    rows.forEach((row) => {
      const branch = String(row.company_branch || "").trim();
      if (branch && !branches.includes(branch)) branches.push(branch);
    });
  }
  return branches;
};

const minPoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
});

const getOtherDbForSite = (site) => {
  const hasConfiguredC25OtherDb = Boolean(
    otherC25DB && otherC25DB.config && otherC25DB.config.database,
  );
  const normalizedSite = String(site || "").trim().toUpperCase();
  if (normalizedSite === "BROAKTRC25" || normalizedSite.includes("C25")) {
    return hasConfiguredC25OtherDb ? otherC25DB : otherDB;
  }
  return otherDB;
};



const validateApiToken = async (req, res, next) => {
  const authHeader = req.header("Authorization");
  const token =
    authHeader && authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";

  if (!token) {
    return res.status(401).json({
      code: 401,
      message: "No token provided",
      status: "error",
    });
  }

  let tokenRecord;
  try {
    const currentTime = moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
    tokenRecord = await otherDB.query(
      `SELECT  expires_at AS expires_at_raw
       FROM tbl_api_tokens
       WHERE token = :token
         AND expires_at > :currentTime
       LIMIT 1`,
      {
        replacements: { token, currentTime },
        // logging: false,
        type: otherDB.QueryTypes.SELECT,
      },
    );
    console.log(`Token validation query executed for token: ${tokenRecord}`);
  } catch (error) {
    console.error("Error validating API token:", error);
    return res.status(500).json({
      code: 500,
      message: "Token validation failed due to a server/database error",
      status: "error",
    });
  }

  if (!tokenRecord.length) {
    return res.status(401).json({
      code: 401,
      message: "Invalid OR the token has been expiredssssssssssssssssssss",
      status: "error",
    });
  }

  req.client_code = tokenRecord[0].client_code;
  req.apiClientCode = tokenRecord[0].client_code;
  return next();
};

const validateSite = (req, res, next) => {
  const site = req.query.site;

  if (!site) {
    return res.status(400).json({
      success: false,
      status: "error",
      message: "site query parameter is required",
    });
  }

  if (String(site) === "0") {
    return res.status(403).json({
      success: false,
      status: "error",
      message: "The requested site is invalid",
    });
  }

  req.site = site;
  return next();
};

const requiredQuery = (req, res, fields) => {
  const missing = fields.filter((field) => {
    const value = req.query[field];
    return typeof value !== "string" || value.trim() === "";
  });

  if (missing.length) {
    res.status(400).json({
      success: false,
      status: "error",
      message: `Required query parameter(s): ${missing.join(", ")}`,
    });
    return false;
  }

  return true;
};

const handleError = (res, error, endpoint) => {
  console.error(`MIN PO API ${endpoint} failed:`, error);
  return res.status(500).json({
    success: false,
    status: "error",
    message: "Unable to retrieve the requested data",
  });
};

const normalizeInvoiceNumber = (invoiceNumber) =>
  String(invoiceNumber || "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();

const hasNumericValue = (value) =>
  (typeof value === "number" ||
    (typeof value === "string" && value.trim() !== "")) &&
  Number.isFinite(Number(value));

router.get(
  "/min-po-automation/po",
  validateApiToken,
  validateSite,
  async (req, res) => {
    if (!requiredQuery(req, res, ["poNumber"])) return;

    try {
      const inventoryDb = getInventoryDbForSite(req.site);
      const rows = await inventoryDb.query(
        `SELECT
           po.ID AS line_id,
           po.po_transaction,
           po.po_full_date,
           po.po_status,
           po.approval_status,
           po.po_vendor_reg_id,
           vendor.ven_name,
           po.po_cost_center,
           po.status_remark,
           cost_center.cost_center_name,
           cost_center.cost_center_short_name,
           po.po_project_name,
           project.project_description,
           po.po_part_no,
           component.component_key AS resolved_component_key,
           component.c_part_no,
           component.c_name,
           po.po_hsncode,
           units.units_name,
           po.po_order_qty,
           po.po_order_rate,
           po.po_currency,
           po.po_gstrate,
           po.po_pending_qty,
           COALESCE(receipts.received_qty, 0) AS received_qty
         FROM po_purchase_req AS po
         LEFT JOIN ven_basic_detail AS vendor
           ON vendor.ven_register_id = po.po_vendor_reg_id
         LEFT JOIN cost_center
           ON cost_center.cost_center_key = po.po_cost_center
         LEFT JOIN project_master AS project
           ON project.project_name = po.po_project_name
         LEFT JOIN components AS component
           ON component.component_key = COALESCE(
             (SELECT matched_component.component_key
              FROM components AS matched_component
              WHERE matched_component.component_key = po.po_part_no
              LIMIT 1),
             (SELECT matched_component.component_key
              FROM components AS matched_component
              WHERE matched_component.ID = po.po_part_no
              LIMIT 1)
           )
         LEFT JOIN units
           ON units.units_id = component.c_uom
         LEFT JOIN (
           SELECT in_po_transaction_id, components_id,
                  SUM(COALESCE(qty, 0) + COALESCE(other_qty, 0)) AS received_qty
           FROM rm_location
           WHERE company_branch = :site
             AND in_module = 'IN-PO'
             AND trans_type = 'INWARD'
             AND COALESCE(is_reversed, 'N') = 'N'
           GROUP BY in_po_transaction_id, components_id
         ) AS receipts
           ON receipts.in_po_transaction_id = po.po_transaction
          AND receipts.components_id = COALESCE(
            component.component_key,
            po.po_part_no
          )
         WHERE po.company_branch = :site
           AND po.po_transaction = :poNumber
           AND po.po_part_status = 'ACTIVE'
         ORDER BY po.ID`,
        {
          replacements: { site: req.site, poNumber: req.query.poNumber.trim() },
          type: inventoryDb.QueryTypes.SELECT,
        },
      );

      if (!rows.length) {
        return res.status(404).json({
          success: false,
          status: "error",
          code: "PO_NOT_FOUND",
          message: "Purchase order not found for this site",
        });
      }

      const first = rows[0];
      const poStatus = String(first.po_status || "");
      const approvalStatuses = new Set(
        rows.map((row) => String(row.approval_status || "")),
      );
      const approvalStatus =
        approvalStatuses.size === 1
          ? Array.from(approvalStatuses)[0]
          : "MIXED";
      const approvalLabels = {
        P: "PENDING",
        A: "APPROVED",
        D: "CANCELLED",
        R: "REJECTED",
      };
      return res.json({
        success: true,
        status: "success",
        data: {
          site: req.site,
          poNumber: first.po_transaction,
          date: moment(first.po_full_date).format("DD-MM-YYYY HH:mm:ss"),
          status:approvalLabels[approvalStatus],
          vendorCode: first.po_vendor_reg_id,
          vendorName: first.ven_name,
          costCenter: first.po_cost_center,
          costCenterName: first.cost_center_name,
          projectCode: first.po_project_name,
          projectDescription: first.project_description,
          poRemark: first.status_remark,
          lines: rows.map((row) => {
            const orderedQty = Number(row.po_order_qty) || 0;
            const receivedQty = Number(row.received_qty) || 0;
            return {
              // lineId: row.line_id,
              componentCode: row.resolved_component_key || row.po_part_no,
              partNo: row.c_part_no,
              description: row.c_name,
              hsn: row.po_hsncode,
              uom: row.units_name,
              orderedQty,
              receivedQty,
              pendingQty: Math.max(0, orderedQty - receivedQty),
              rate: row.po_order_rate,
              currency: row.po_currency,
              gstRate: row.po_gstrate,
            };
          }),
        },
      });
    } catch (error) {
      return handleError(res, error, "Get PO");
    }
  },
);

router.get(
  "/min-po-automation/vendors",
  validateApiToken,
  validateSite,
  async (req, res) => {
    const hasValue = (field) =>
      typeof req.query[field] === "string" && req.query[field].trim() !== "";
    const hasVendorCode = hasValue("vendorCode");
    const hasGstin = hasValue("gstin");
    const hasPan = hasValue("pan");

    if ((!hasVendorCode && !hasGstin && !hasPan) || (hasGstin && hasPan)) {
      return res.status(400).json({
        success: false,
        status: "error",
        message:
          "Provide vendorCode, gstin, or pan. vendorCode may be combined with either gstin or pan, but gstin and pan cannot be combined.",
      });
    }

    const filters = [];
    const replacements = { site: req.site };
    if (hasVendorCode) {
      filters.push("vendor.ven_register_id = :vendorCode");
      replacements.vendorCode = req.query.vendorCode.trim();
    }
    if (hasGstin) {
      filters.push(`EXISTS (
        SELECT 1
        FROM ven_address_detail AS gstin_address
        WHERE gstin_address.ven_id = vendor.ven_register_id
          AND gstin_address.ven_add_gst = :gstin
      )`);
      replacements.gstin = req.query.gstin.trim();
    }
    if (hasPan) {
      filters.push("vendor.ven_pan_no = :pan");
      replacements.pan = req.query.pan.trim();
    }

    try {
      const vendors = await invtDB.query(
        `SELECT
           vendor.ven_register_id,
           vendor.ven_name,
           vendor.ven_pan_no,
           vendor.status,
           address.ven_add_gst,
           address.ven_state,
           state_code.state_name
         FROM ven_basic_detail AS vendor
         LEFT JOIN ven_address_detail AS address
           ON address.ven_id = vendor.ven_register_id
         LEFT JOIN state_code
           ON state_code.state_code = address.ven_state
         WHERE ${filters.join(" AND ")}
           AND EXISTS (
             SELECT 1
             FROM po_purchase_req AS site_po
             WHERE site_po.po_vendor_reg_id = vendor.ven_register_id
               AND site_po.company_branch = :site
           )
         ORDER BY vendor.ven_register_id, address.ven_address_id`,
        {
          replacements,
          type: invtDB.QueryTypes.SELECT,
        },
      );

      const vendorMap = new Map();
      const gstinKeys = new Map();
      vendors.forEach((vendor) => {
        if (!vendorMap.has(vendor.ven_register_id)) {
          vendorMap.set(vendor.ven_register_id, {
            vendorCode: vendor.ven_register_id,
            name: vendor.ven_name,
            pan: vendor.ven_pan_no,
            status: vendor.status === "A" ? "active" : "blocked",
            gstins: [],
          });
          gstinKeys.set(vendor.ven_register_id, new Set());
        }

        if (vendor.ven_add_gst) {
          const uniqueKey = `${vendor.ven_add_gst}|${vendor.ven_state || ""}`;
          const vendorGstins = gstinKeys.get(vendor.ven_register_id);
          if (!vendorGstins.has(uniqueKey)) {
            vendorGstins.add(uniqueKey);
            vendorMap.get(vendor.ven_register_id).gstins.push({
              gstin: vendor.ven_add_gst,
              state: vendor.state_name,
              stateCode: vendor.ven_state,
              stateName: vendor.state_name,
            });
          }
        }
      });

      const data = Array.from(vendorMap.values());
      if (!data.length) {
        return res.status(404).json({
          success: false,
          status: "error",
          message: "Vendor not found",
        });
      }

      return res.json({ success: true, status: "success", data });
    } catch (error) {
      return handleError(res, error, "Vendor lookup");
    }
  },
);

router.get(
  "/min-po-automation/locations",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    try {
      const inventoryDb = getInventoryDbForSite(req.site);
      const locationType = String(req.query.type || "RM").trim().toUpperCase();
      if (!["RM", "CONS"].includes(locationType)) {
        return res.status(400).json({
          success: false,
          status: "error",
          message: "type must be RM or CONS",
        });
      }
      const allotments = await inventoryDb.query(
        `SELECT locations
         FROM location_allotted
         WHERE loc_all_key = :locationKey
         LIMIT 1`,
        {
          replacements: {
            locationKey:
              locationType === "CONS"
                ? "20220913142318"
                : "20220212103028",
          },
          type: inventoryDb.QueryTypes.SELECT,
        },
      );

      if (!allotments.length || !allotments[0].locations) {
        return res.json({
          success: true,
          status: "success",
          data: {
            site: req.site,
            type: locationType,
            componentCode: req.query.componentCode || null,
            componentSpecificRestrictionsAvailable: false,
            locations: [],
          },
        });
      }

      const allowedLocationKeys = allotments[0].locations
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean);

      if (!allowedLocationKeys.length) {
        return res.json({
          success: true,
          status: "success",
          data: {
            site: req.site,
            type: locationType,
            componentCode: req.query.componentCode || null,
            componentSpecificRestrictionsAvailable: false,
            locations: [],
          },
        });
      }

      const locations = await inventoryDb.query(
        `SELECT
           location_key,
           loc_name,
           loc_type,
           loc_for
         FROM location_main
         WHERE location_key IN (:locationKeys)
         AND loc_status = 'ACTIVE'
         ${locationType === "RM" ? "AND company_branch = :site" : ""}
         ORDER BY loc_name`,
        {
          replacements: {
            locationKeys: allowedLocationKeys,
          ...(locationType === "RM" ? { site: req.site } : {}),
          },
          type: inventoryDb.QueryTypes.SELECT,
        },
      );

      return res.json({
        success: true,
        status: "success",
        data: {
          type: locationType,
          locations: locations.map((location) => ({
            code: location.location_key,
            name: location.loc_name,
            purpose: location.loc_for,
          })),
        },
      });
    } catch (error) {
      return handleError(res, error, "Locations");
    }
  },
);

router.get(
  "/min-po-automation/duplicate-check",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    if (!requiredQuery(req, res, ["vendorCode", "invoiceNumber", "invoiceDate"])) {
      return;
    }

    const normalizedRequested = normalizeInvoiceNumber(
      req.query.invoiceNumber.trim(),
    );
    if (!normalizedRequested) {
      return res.status(400).json({
        success: false,
        status: "error",
        code: "FIELD_INVALID",
        message: "invoiceNumber must contain at least one letter or digit",
      });
    }

    const parsedDate = req.query.invoiceDate;
    // if (!parsedDate.isValid()) {
    //   return res.status(400).json({
    //     success: false,
    //     status: "error",
    //     code: "FIELD_INVALID",
    //     message: "invoiceDate must use ISO format YYYY-MM-DD",
    //   });
    // }

    try {
      const matches = await invtDB.query(
        `SELECT
           in_transaction_id,
           in_po_transaction_id,
           in_vendor_name,
           in_po_invoice_id,
           invoice_date,
           insert_date,
           components_id,
           qty,
           other_qty
         FROM rm_location
         WHERE company_branch = :site
           AND in_module = 'IN-PO'
           AND trans_type = 'INWARD'
           AND COALESCE(is_reversed, 'N') = 'N'
           AND in_vendor_name = :vendorCode
           AND DATE(invoice_date) = :invoiceDate`,
        {
          replacements: {
            site: req.site,
            vendorCode: req.query.vendorCode.trim(),
            invoiceDate: parsedDate,
          },
          type: invtDB.QueryTypes.SELECT,
        },
      );

      const matchingRows = matches.filter(
        (row) =>
          normalizeInvoiceNumber(row.in_po_invoice_id || "") ===
          normalizedRequested,
      );
      const entries = new Map();

      matchingRows.forEach((row) => {
        if (!entries.has(row.in_transaction_id)) {
          entries.set(row.in_transaction_id, {
            minNumber: row.in_transaction_id,
            date: moment(row.insert_date).format("DD-MM-YYYY"),
            // status: "posted",
            poNumber: row.in_po_transaction_id,
            vendorCode: row.in_vendor_name,
            invoiceNumber: row.in_po_invoice_id,
            invoiceDate: row.invoice_date,
            lines: [],
          });
        }
        entries.get(row.in_transaction_id).lines.push({
          componentCode: row.components_id,
          quantity: Number(row.qty || 0) + Number(row.other_qty || 0),
        });
      });

      const data = Array.from(entries.values());
      return res.json({
        success: true,
        status: "success",
        data: { duplicate: data.length > 0, entries: data },
      });
    } catch (error) {
      return handleError(res, error, "Duplicate check");
    }
  },
);

router.get(
  "/min-po-automation/material-in",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    if (req.query.idempotencyKey) {
      return res.status(501).json({
        success: false,
        status: "error",
        code: "IDEMPOTENCY_LOOKUP_UNAVAILABLE",
        message:
          "The current Material In records do not persist idempotency keys; use minNumber",
      });
    }
    if (!requiredQuery(req, res, ["minNumber"])) return;

    try {
      const lines = await invtDB.query(
        `SELECT
           rm.in_transaction_id,
           rm.is_reversed,
           rm.insert_date,
           rm.in_vendor_name,
           vendor.ven_name,
           rm.in_po_transaction_id,
           rm.in_po_invoice_id,
           rm.invoice_date,
           rm.components_id,
           component.c_part_no,
           component.c_name,
           units.units_name,
           rm.qty,
           rm.other_qty,
           rm.in_po_rate,
           rm.in_hsn_code,
           rm.in_gst_rate,
           rm.in_gst_cgst,
           rm.in_gst_sgst,
           rm.in_gst_igst,
           rm.loc_in,
           location.loc_name,
           rm.any_remark
         FROM rm_location AS rm
         LEFT JOIN ven_basic_detail AS vendor
           ON vendor.ven_register_id = rm.in_vendor_name
         LEFT JOIN components AS component
           ON component.component_key = rm.components_id
         LEFT JOIN units
           ON units.units_id = component.c_uom
         LEFT JOIN location_main AS location
           ON location.location_key = rm.loc_in
         WHERE rm.company_branch = :site
           AND rm.in_module = 'IN-PO'
           AND rm.trans_type = 'INWARD'
           AND rm.in_transaction_id = :minNumber
         ORDER BY rm.ID`,
        {
          replacements: {
            site: req.site,
            minNumber: req.query.minNumber.trim(),
          },
          type: invtDB.QueryTypes.SELECT,
        },
      );

      if (!lines.length) {
        return res.status(404).json({
          success: false,
          status: "error",
          message: "Material In not found",
        });
      }

      const first = lines[0];
      return res.json({
        success: true,
        status: "success",
        data: {
          site: req.site,
          minNumber: first.in_transaction_id,
          minDate: moment(first.insert_date).format("DD-MM-YYYY HH:mm:ss"),
          vendorCode: first.in_vendor_name,
          vendorName: first.ven_name,
          poNumber: first.in_po_transaction_id,
          invoiceNumber: first.in_po_invoice_id,
          invoiceDate: first.invoice_date,
          lines: lines.map((line) => ({
            componentCode: line.components_id,
            partNo: line.c_part_no,
            description: line.c_name,
            uom: line.units_name,
            quantity: Number(line.qty || 0) + Number(line.other_qty || 0),
            rate: line.in_po_rate,
            hsn: line.in_hsn_code,
            gstRate: line.in_gst_rate,
            cgst: line.in_gst_cgst,
            sgst: line.in_gst_sgst,
            igst: line.in_gst_igst,
            locationCode: line.loc_in,
            locationName: line.loc_name,
            remarks: line.any_remark,
          })),
        },
      });
    } catch (error) {
      return handleError(res, error, "Get Material In");
    }
  },
);

router.get(
  "/min-po-automation/item-master",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    if (!requiredQuery(req, res, ["componentCode"])) return;

    try {
      const components = await invtDB.query(
        `SELECT
           component.c_hsn,
           component.c_gst,
           units.units_name,
           last_receipt.in_po_rate AS last_rate,
           last_receipt.loc_in AS last_location_code,
           location.loc_name AS last_location_name
         FROM components AS component
         LEFT JOIN units
           ON units.units_id = component.c_uom
         LEFT JOIN (
           SELECT rm.components_id, rm.in_po_rate, rm.loc_in
           FROM rm_location AS rm
           INNER JOIN (
             SELECT components_id, MAX(ID) AS latest_id
             FROM rm_location
             WHERE company_branch = :site
               AND trans_type = 'INWARD'
               AND COALESCE(is_reversed, 'N') = 'N'
               AND in_po_rate IS NOT NULL
               AND CAST(in_po_rate AS CHAR) NOT IN ('', '--')
             GROUP BY components_id
           ) AS latest
             ON latest.latest_id = rm.ID
         ) AS last_receipt
           ON last_receipt.components_id = component.component_key
         LEFT JOIN location_main AS location
           ON location.location_key = last_receipt.loc_in
         WHERE component.c_is_enabled = 'Y'
           AND (component.component_key = :componentCode
             OR component.c_part_no = :componentCode
             OR component.c_new_part_no = :componentCode)
         LIMIT 1`,
        {
          replacements: {
            site: req.site,
            componentCode: req.query.componentCode.trim(),
          },
          type: invtDB.QueryTypes.SELECT,
        },
      );

      if (!components.length) {
        return res.status(404).json({
          success: false,
          status: "error",
          message: "Active item not found",
        });
      }

      const item = components[0];
      return res.json({
        success: true,
        status: "success",
        data: {
          hsn: item.c_hsn,
          gstRate: item.c_gst,
          uom: item.units_name,
          lastRate: item.last_rate,
          lastLocation: item.last_location_code
            ? {
                code: item.last_location_code,
                name: item.last_location_name,
              }
            : null,
        },
      });
    } catch (error) {
      return handleError(res, error, "Item master");
    }
  },
);

const createError = (code, field, message, expected, received) => ({
  code,
  field,
  message,
  expected: expected === undefined ? null : expected,
  received: received === undefined ? null : received,
});

const validateInvoiceFile = (file, field) => {
  const extension = path.extname(file.originalname).toLowerCase();
  const validType =
    (extension === ".pdf" && file.mimetype === "application/pdf") ||
    ([".jpg", ".jpeg"].includes(extension) && file.mimetype === "image/jpeg") ||
    (extension === ".png" && file.mimetype === "image/png");
  const signatureValid =
    (extension === ".pdf" &&
      file.buffer.subarray(0, 5).toString() === "%PDF-") ||
    (extension === ".png" &&
      file.buffer
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    ([".jpg", ".jpeg"].includes(extension) &&
      file.buffer[0] === 0xff &&
      file.buffer[1] === 0xd8);

  if (!validType || !signatureValid || file.size <= 0) {
    return createError(
      "ATTACHMENT_INVALID",
      field,
      "Only non-empty PDF, JPG, and PNG files are accepted",
      "PDF/JPG/PNG up to 10 MB",
      file.originalname,
    );
  }
  return null;
};

const validateApiSiteAccess = (req, res, next) => {
  let apiSiteAccess;
  try {
    apiSiteAccess = JSON.parse(process.env.MIN_PO_API_SITE_ACCESS || "{}");
  } catch (error) {
    console.error("MIN PO API site access configuration is invalid:", error);
    return res.status(503).json({
      success: false,
      status: "error",
      code: "CREATE_API_NOT_CONFIGURED",
      message: "MIN_PO_API_SITE_ACCESS must be valid JSON",
    });
  }

  if (
    !apiSiteAccess ||
    typeof apiSiteAccess !== "object" ||
    Array.isArray(apiSiteAccess)
  ) {
    return res.status(503).json({
      success: false,
      status: "error",
      code: "CREATE_API_NOT_CONFIGURED",
      message: "MIN_PO_API_SITE_ACCESS must be a JSON object",
    });
  }

  const permittedSites = apiSiteAccess[String(req.apiClientCode || "API")];
  if (!Array.isArray(permittedSites)) {
    return res.status(503).json({
      success: false,
      status: "error",
      code: "CREATE_API_NOT_CONFIGURED",
      message: "API client site permissions are not configured",
    });
  }
  if (!permittedSites.map(String).includes(String(req.site))) {
    return res.status(403).json({
      success: false,
      status: "error",
      errors: [
        createError(
          "NOT_AUTHORISED",
          "site",
          "API client is not permitted to upload Material In invoices for this site",
          permittedSites,
          req.site,
        ),
      ],
    });
  }
  return next();
};

const money2 = (value) =>
  Math.round((Number(value) + Number.EPSILON) * 100) / 100;

const invoiceKey = (site, vendorCode, invoiceNumber, invoiceDate) =>
  [site, vendorCode, normalizeInvoiceNumber(invoiceNumber), invoiceDate].join(
    "|",
  );

const normalizeLegacyMinPayload = async (body, site, apiCreator) => {
  const inventoryDb = getInventoryDbForSite(site);
  const arrayFields = [
    "component",
    "qty",
    "rate",
    "currency",
    "exchange",
    "invoice",
    "invoiceDate",
    "hsncode",
    "gsttype",
    "gstrate",
    "cgst",
    "sgst",
    "igst",
    "location",
  ];
  const values = {};
  arrayFields.forEach((field) => {
    values[field] = Array.isArray(body[field]) ? body[field] : [body[field]];
  });
  const lineCount = values.component.filter(
    (component) => component !== undefined && component !== null,
  ).length;
  const errors = [];
  if (!lineCount) {
    return {
      errors: [
        createError(
          "FIELD_INVALID",
          "component",
          "At least one component line is required",
          "one or more components",
          body.component,
        ),
      ],
    };
  }
  arrayFields.forEach((field) => {
    if (values[field].length !== lineCount) {
      errors.push(
        createError(
          "FIELD_INVALID",
          field,
          `${field} must have one value per component`,
          lineCount,
          values[field].length,
        ),
      );
    }
  });
  if (errors.length) return { errors };

  if (String(body.companybranch || "") !== String(site)) {
    return {
      errors: [
        createError(
          "NOT_AUTHORISED",
          "companybranch",
          "Payload companybranch must match the site query parameter",
          site,
          body.companybranch,
        ),
      ],
    };
  }

  const poRows = await inventoryDb.query(
    `SELECT *
     FROM po_purchase_req
     WHERE company_branch = :site
       AND po_transaction = :poNumber
       AND po_part_status = 'ACTIVE'
     ORDER BY ID`,
    {
      replacements: { site, poNumber: String(body.poid || "") },
      type: inventoryDb.QueryTypes.SELECT,
    },
  );
  if (!poRows.length) {
    const otherSitePo = await findPoBranchesAcrossDatabases(body.poid);
    return {
      errors: [
        createError(
          otherSitePo.length ? "PO_SITE_MISMATCH" : "PO_NOT_FOUND",
          "poid",
          otherSitePo.length
            ? "PO does not belong to the requested site"
            : "PO was not found",
          otherSitePo.length
            ? otherSitePo
            : "existing PO number",
          body.poid,
        ),
      ],
    };
  }
  const po = poRows[0];
  const vendorAddresses = await inventoryDb.query(
    `SELECT ven_add_gst
     FROM ven_address_detail
     WHERE ven_id = :vendorCode
       AND ven_address_id = :vendorAddress
     LIMIT 1`,
    {
      replacements: {
        vendorCode: po.po_vendor_reg_id,
        vendorAddress: po.po_ven_add_id,
      },
      type: inventoryDb.QueryTypes.SELECT,
    },
  );
  let siteStateCode = "";
  try {
    const siteStateCodes = JSON.parse(
      process.env.MIN_PO_SITE_STATE_CODES || "{}",
    );
    siteStateCode = String(siteStateCodes[site] || "");
  } catch (error) {
    console.error("MIN PO API site state configuration is invalid:", error);
  }

  const invoiceNumber = String(values.invoice[0] || "");
  const legacyDate = moment(values.invoiceDate[0], "DD-MM-YYYY", true);
  const invoiceDate = legacyDate.isValid()
    ? legacyDate.format("YYYY-MM-DD")
    : String(values.invoiceDate[0] || "");
  const sharedFields = ["invoice", "invoiceDate", "gsttype", "currency", "exchange"];
  sharedFields.forEach((field) => {
    const firstValue =
      field === "invoiceDate" && legacyDate.isValid()
        ? invoiceDate
        : String(values[field][0] || "");
    values[field].forEach((value, index) => {
      const currentValue =
        field === "invoiceDate"
          ? (() => {
              const date = moment(value, "DD-MM-YYYY", true);
              return date.isValid() ? date.format("YYYY-MM-DD") : String(value || "");
            })()
          : String(value || "");
      if (currentValue !== firstValue) {
        errors.push(
          createError(
            field === "currency" || field === "exchange"
              ? "CURRENCY_MISMATCH"
              : "FIELD_INVALID",
            `${field}[${index}]`,
            `${field} must be the same for all lines in one Material In`,
            firstValue,
            value,
          ),
        );
      }
    });
  });
  if (errors.length) return { errors };

  const usedPoLineIds = new Set();
  const lines = values.component.map((componentCode, index) => {
    const poLine = poRows.find(
      (row) =>
        String(row.po_part_no) === String(componentCode) &&
        !usedPoLineIds.has(String(row.ID)),
    );
    if (poLine) usedPoLineIds.add(String(poLine.ID));
    const outLocation = body.out_location
      ? Array.isArray(body.out_location)
        ? body.out_location[index]
        : body.out_location
      : 0;
    return {
      lineId: poLine ? poLine.ID : null,
      componentCode: String(componentCode || ""),
      quantity: values.qty[index],
      rate: values.rate[index],
      taxableValue: Number(values.qty[index]) * Number(values.rate[index]),
      gstRate: values.gstrate[index],
      cgst: values.cgst[index],
      sgst: values.sgst[index],
      igst: values.igst[index],
      hsn: String(values.hsncode[index] || ""),
      location: String(values.location[index] || ""),
      autoConsume: String(outLocation || "0") === "0" ? "N" : "Y",
      autoConsumeLocation:
        String(outLocation || "0") === "0" ? undefined : String(outLocation),
      manualMfgCode: String(
        (Array.isArray(body.manual_mfg_code)
          ? body.manual_mfg_code[index]
          : body.manual_mfg_code) || "--",
      ),
      remarks: String(
        (Array.isArray(body.remark) ? body.remark[index] : body.remark) || "",
      ),
    };
  });
  const sumField = (field) =>
    money2(
      values[field].reduce((sum, value) => sum + (Number(value) || 0), 0),
    );
  const taxableValue = money2(
    lines.reduce((sum, line) => sum + (Number(line.taxableValue) || 0), 0),
  );
  const cgst = sumField("cgst");
  const sgst = sumField("sgst");
  const igst = sumField("igst");
  const roundOff = 0;

  return {
    payload: {
      header: {
        site: String(body.companybranch),
        poNumber: String(body.poid || ""),
        vendorCode: String(po.po_vendor_reg_id || ""),
        invoiceNumber,
        invoiceDate,
        gstin: String(vendorAddresses[0] ? vendorAddresses[0].ven_add_gst : "INVALID"),
        gstType: String(values.gsttype[0] || ""),
        placeOfSupply: siteStateCode.padStart(2, "0"),
        currency: String(values.currency[0] || ""),
        exchangeRate: values.exchange[0],
        idempotencyKey: invoiceKey(
          site,
          po.po_vendor_reg_id,
          invoiceNumber,
          invoiceDate,
        ),
        approver: String(apiCreator || "API"),
        irn: String(body.irn || "--"),
        qrScan: String(body.qrScan || "--"),
        remarks: String(
          (Array.isArray(body.remark) ? body.remark[0] : body.remark) || "",
        ),
        totals: {
          taxableValue,
          cgst,
          sgst,
          igst,
          roundOff,
          invoiceTotal: money2(taxableValue + cgst + sgst + igst + roundOff),
        },
      },
      lines,
    },
  };
};

const gstinIsValid = (value) => {
  const gstin = String(value || "").trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
    return false;
  }
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let factor = 2;
  let sum = 0;
  for (let index = 13; index >= 0; index -= 1) {
    const product = alphabet.indexOf(gstin[index]) * factor;
    sum += Math.floor(product / 36) + (product % 36);
    factor = factor === 2 ? 1 : 2;
  }
  return gstin[14] === alphabet[(36 - (sum % 36)) % 36];
};

const uploadMinInvoice = (req, res, next) => {
  minPoUpload.array("attachments", 10)(req, res, (error) => {
    if (!error) return next();
    return res.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({
      success: false,
      status: "error",
      errors: [
        createError(
          "ATTACHMENT_INVALID",
          "attachments",
          error.message,
          "up to 10 files, 10 MB each",
          null,
        ),
      ],
    });
  });
};

router.post(
  "/min-po-automation/upload-invoice",
  // validateApiToken,
  validateSite,
  // validateApiSiteAccess,
  uploadMinInvoice,
  async (req, res) => {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      return res.status(422).json({
        success: false,
        status: "error",
        errors: [
          createError(
            "ATTACHMENT_MISSING",
            "attachments",
            "At least one invoice file is required",
            "one or more PDF, JPG, or PNG files",
            0,
          ),
        ],
      });
    }

    const errors = files
      .map((file, index) =>
        validateInvoiceFile(file, `attachments[${index}]`),
      )
      .filter(Boolean);
    if (errors.length) {
      return res.status(422).json({ success: false, status: "error", errors });
    }

    const uploadedKeys = [];
    try {
      const { s3Config } = require("../../../config/awsConfig");
      const s3Path = "uploads/2025/2025-09/uploads/minInvoices";
      const filenames = [];
      for (const file of files) {
        const filename = `INV${crypto.randomBytes(16).toString("hex")}${path
          .extname(file.originalname)
          .toLowerCase()}`;
        const key = `${s3Path}/${filename}`;
        await s3Config.uploadFile(
          { buffer: file.buffer, mimetype: file.mimetype },
          key,
        );
        uploadedKeys.push(key);
        filenames.push(filename);
      }

      return res.status(201).json({
        success: true,
        status: "success",
        message: "Invoice files uploaded",
        data: filenames.join(","),
        files: filenames,
      });
    } catch (error) {
      console.error("MIN PO API invoice upload failed:", error);
      if (uploadedKeys.length) {
        const { s3Config } = require("../../../config/awsConfig");
        for (const key of uploadedKeys) {
          try {
            await s3Config.deleteObject(key);
          } catch (cleanupError) {
            console.error("MIN PO invoice upload cleanup failed:", cleanupError);
          }
        }
      }
      return res.status(500).json({
        success: false,
        status: "error",
        code: "ATTACHMENT_UPLOAD_FAILED",
        message: "Invoice files could not be uploaded",
      });
    }
  },
);

router.post(
  "/min-po-automation/material-in-from-po",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    let payload;
    if (typeof req.body.payload === "string") {
      try {
        payload = JSON.parse(req.body.payload);
      } catch (error) {
        return res.status(400).json({
          success: false,
          status: "error",
          errors: [
            createError(
              "FIELD_INVALID",
              "payload",
              "payload must be valid JSON",
              '{ "header": {}, "lines": [] }',
              null,
            ),
          ],
        });
      }
    } else if (req.body.poid) {
      try {
        const normalized = await normalizeLegacyMinPayload(
          req.body,
          req.site,
          req.apiClientCode,
        );
        if (normalized.errors) {
          return res
            .status(422)
            .json({ success: false, status: "error", errors: normalized.errors });
        }
        payload = normalized.payload;
      } catch (error) {
        console.error("MIN PO API legacy payload normalization failed:", error);
        const errorCode =
          error &&
          (error.code ||
            (error.original && error.original.code) ||
            (error.parent && error.parent.code));
        const databaseUnavailable = [
          "EHOSTUNREACH",
          "ECONNREFUSED",
          "ETIMEDOUT",
          "ECONNRESET",
          "ER_NO_DB_ERROR",
        ].includes(errorCode);
        return res.status(databaseUnavailable ? 503 : 500).json({
          success: false,
          status: "error",
          code: databaseUnavailable
            ? "DATABASE_UNAVAILABLE"
            : "MATERIAL_IN_CREATE_FAILED",
          message: databaseUnavailable
            ? "Inventory database is unavailable; retry shortly or contact support."
            : "Legacy Material In payload could not be normalized",
        });
      }
    } else {
      return res.status(400).json({
        success: false,
        status: "error",
        errors: [
          createError(
            "FIELD_INVALID",
            "payload",
            "Send the legacy poMIN request fields or a payload JSON field",
            "legacy poMIN fields",
            null,
          ),
        ],
      });
    }

    const header = payload && payload.header;
    const lines = payload && payload.lines;
    const apiCreator = "CRN8527467";
    const invtDB = getInventoryDbForSite(req.site);
    const errors = [];
    if (!header || !Array.isArray(lines) || !lines.length) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "payload",
          "A header and at least one line are required",
          '{ "header": {}, "lines": [] }',
          null,
        ),
      );
    }
    if (errors.length) {
      return res.status(422).json({ success: false, status: "error", errors });
    }

    const suppliedOutLocations =
      payload.out_location !== undefined
        ? payload.out_location
        : req.body.out_location;
    lines.forEach((line, index) => {
      if (suppliedOutLocations !== undefined) {
        const outLocation = Array.isArray(suppliedOutLocations)
          ? suppliedOutLocations[index]
          : suppliedOutLocations;
        const hasOutLocation =
          outLocation !== undefined &&
          outLocation !== null &&
          String(outLocation).trim() !== "" &&
          String(outLocation) !== "0";
        line.autoConsume = hasOutLocation ? "Y" : "N";
        line.autoConsumeLocation = hasOutLocation
          ? String(outLocation)
          : undefined;
      } else if (line.autoConsume === undefined) {
        line.autoConsume = line.autoConsumeLocation ? "Y" : "N";
      }
    });

    if (String(header.site || "") !== String(req.site)) {
      errors.push(
        createError(
          "NOT_AUTHORISED",
          "header.site",
          "Payload site must match the site query parameter",
          req.site,
          header.site,
        ),
      );
    }
    [
      "poNumber",
      "vendorCode",
      "invoiceNumber",
      "invoiceDate",
      "gstin",
      "gstType",
      "placeOfSupply",
      "currency",
      "idempotencyKey",
      "approver",
    ].forEach((field) => {
      if (
        typeof header[field] !== "string" ||
        header[field].trim() === "" ||
        header[field].length > 100 ||
        /[\u0000-\u001f]/.test(header[field])
      ) {
        errors.push(
          createError(
            "FIELD_INVALID",
            `header.${field}`,
            `${field} is required`,
            "non-empty string",
            header[field],
          ),
        );
      }
    });
    if (
      header.remarks !== undefined &&
      (typeof header.remarks !== "string" || header.remarks.length > 1000)
    ) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.remarks",
          "Remarks must be a string of at most 1000 characters",
          "string up to 1000 characters",
          header.remarks,
        ),
      );
    }
    if (
      typeof header.invoiceNumber === "string" &&
      !/^[A-Za-z0-9][A-Za-z0-9\s./_-]{0,99}$/.test(header.invoiceNumber)
    ) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.invoiceNumber",
          "Invoice number contains unsupported characters or is too long",
          "letters, digits, spaces, dot, slash, underscore, or hyphen",
          header.invoiceNumber,
        ),
      );
    }
    const parsedInvoiceDate = moment(header.invoiceDate, "YYYY-MM-DD", true);
    if (!parsedInvoiceDate.isValid()) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.invoiceDate",
          "Invoice date must use DD-MM-YYYY format",
          "DD-MM-YYYY",
          (() => {
            const displayDate = moment(header.invoiceDate, ["DD-MM-YYYY", "YYYY-MM-DD"], true);
            return displayDate.isValid()
              ? displayDate.format("DD-MM-YYYY")
              : header.invoiceDate;
          })(),
        ),
      );
    } else {
      if (parsedInvoiceDate.isAfter(moment().tz("Asia/Kolkata"), "day")) {
        errors.push(
          createError(
            "DATE_FUTURE",
            "header.invoiceDate",
            "Invoice date cannot be in the future",
            moment().tz("Asia/Kolkata").format("DD-MM-YYYY"),
            parsedInvoiceDate.format("DD-MM-YYYY"),
          ),
        );
      }
    }
    if (!gstinIsValid(header.gstin)) {
      errors.push(
        createError(
          "GSTIN_INVALID",
          "header.gstin",
          "GSTIN format or check digit is invalid",
          "valid 15-character GSTIN",
          header.gstin,
        ),
      );
    }
    const gstTypeValue = String(header.gstType || "").trim().toUpperCase();
    const intraState = ["L", "LOCAL", "INTRA-STATE", "INTRASTATE"].includes(
      gstTypeValue,
    );
    const interState = ["I", "INTER-STATE", "INTERSTATE"].includes(
      gstTypeValue,
    );
    if (!intraState && !interState) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.gstType",
          "GST type must be intra-state or inter-state",
          ["L", "I"],
          header.gstType,
        ),
      );
    }
    if (
      !hasNumericValue(header.exchangeRate) ||
      Number(header.exchangeRate) <= 0
    ) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.exchangeRate",
          "Exchange rate must be a positive number",
          "> 0",
          header.exchangeRate,
        ),
      );
    }
    if (!header.totals || typeof header.totals !== "object") {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.totals",
          "Invoice totals are required",
          "taxableValue, cgst, sgst, igst, roundOff, invoiceTotal",
          header.totals,
        ),
      );
    } else {
      [
        "taxableValue",
        "cgst",
        "sgst",
        "igst",
        "roundOff",
        "invoiceTotal",
      ].forEach((field) => {
        if (!hasNumericValue(header.totals[field])) {
          errors.push(
            createError(
              "FIELD_INVALID",
              `header.totals.${field}`,
              `${field} must be a number`,
              "number",
              header.totals[field],
            ),
          );
        } else if (
          field !== "roundOff" &&
          Number(header.totals[field]) < 0
        ) {
          errors.push(
            createError(
              "FIELD_INVALID",
              `header.totals.${field}`,
              `${field} cannot be negative`,
              "number >= 0",
              header.totals[field],
            ),
          );
        }
      });
    }
    if (!normalizeInvoiceNumber(String(header.invoiceNumber || ""))) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.invoiceNumber",
          "Invoice number must contain letters or digits",
          "letters and/or digits",
          header.invoiceNumber,
        ),
      );
    }
    if (
      typeof header.idempotencyKey !== "string" ||
      header.idempotencyKey.trim().length === 0 ||
      header.idempotencyKey.trim().length > 200
    ) {
      errors.push(
        createError(
          "FIELD_INVALID",
          "header.idempotencyKey",
          "Idempotency key must be 1 to 200 characters",
          "non-empty string",
          header.idempotencyKey,
        ),
      );
    } else {
      const expectedKey = invoiceKey(
        req.site,
        header.vendorCode,
        header.invoiceNumber,
        header.invoiceDate,
      );
      if (
        normalizeInvoiceNumber(header.idempotencyKey) !==
        normalizeInvoiceNumber(expectedKey)
      ) {
        errors.push(
          createError(
            "FIELD_INVALID",
            "header.idempotencyKey",
            "Idempotency key must be built from site, vendor, invoice number, and invoice date",
            expectedKey,
            header.idempotencyKey,
          ),
        );
      }
    }
    if (errors.length) {
      return res.status(422).json({ success: false, status: "error", errors });
    }

    let transaction;
    let invoiceFiles = [];
    try {
      transaction = await invtDB.transaction();
      const poRows = await invtDB.query(
        `SELECT po.*,
                COALESCE(
                  (SELECT component.component_key
                   FROM components AS component
                   WHERE component.component_key = po.po_part_no
                   LIMIT 1),
                  (SELECT component.component_key
                   FROM components AS component
                   WHERE component.ID = po.po_part_no
                   LIMIT 1)
                ) AS resolved_component_key
         FROM po_purchase_req AS po
         WHERE po.company_branch = :site
           AND po.po_transaction = :poNumber
         ORDER BY po.ID
         FOR UPDATE`,
        {
          replacements: { site: req.site, poNumber: header.poNumber },
          type: invtDB.QueryTypes.SELECT,
          transaction,
        },
      );
      if (!poRows.length) {
        const otherSitePo = await findPoBranchesAcrossDatabases(header.poNumber);
        errors.push(
          createError(
            otherSitePo.length ? "PO_SITE_MISMATCH" : "PO_NOT_FOUND",
            "header.poNumber",
            otherSitePo.length
              ? "PO does not belong to the requested site"
              : "PO was not found",
            otherSitePo.length
              ? otherSitePo
              : "existing PO number",
            header.poNumber,
          ),
        );
        await transaction.rollback();
        return res.status(422).json({ success: false, status: "error", errors });
      }

      const duplicateCandidates = await invtDB.query(
        `SELECT in_transaction_id, in_po_invoice_id, invoice_date, insert_by
         FROM rm_location
         WHERE company_branch = :site
           AND in_module = 'IN-PO'
           AND trans_type = 'INWARD'
           AND in_vendor_name = :vendorCode
           AND (
             DATE(invoice_date) = :invoiceDate
             OR (invoice_date IS NULL AND DATE(insert_date) = :invoiceDate)
           )
           AND COALESCE(is_reversed, 'N') <> 'Y'
         FOR UPDATE`,
        {
          replacements: {
            site: req.site,
            vendorCode: header.vendorCode,
            invoiceDate: header.invoiceDate,
          },
          type: invtDB.QueryTypes.SELECT,
          transaction,
        },
      );
      const duplicate = duplicateCandidates.find(
        (row) =>
          normalizeInvoiceNumber(row.in_po_invoice_id || "") ===
          normalizeInvoiceNumber(header.invoiceNumber),
      );
      if (duplicate) {
        if (String(duplicate.insert_by || "") !== apiCreator) {
          errors.push(
            createError(
              "DUPLICATE_INVOICE",
              "header.invoiceNumber",
              "A non-cancelled Material In already exists for this vendor invoice",
              "no existing Material In",
              duplicate.in_transaction_id,
            ),
          );
          await transaction.rollback();
          return res.status(409).json({
            success: false,
            status: "error",
            errors,
          });
        }
        const priorRows = await invtDB.query(
          `SELECT MIN(insert_date) AS min_date
           FROM rm_location
           WHERE company_branch = :site
             AND in_transaction_id = :minNumber
             AND in_module = 'IN-PO'
             AND trans_type = 'INWARD'`,
          {
            replacements: {
              site: req.site,
              minNumber: duplicate.in_transaction_id,
            },
            type: invtDB.QueryTypes.SELECT,
            transaction,
          },
        );
        await transaction.rollback();
        return res.json({
          success: true,
          status: "success",
          data: {
            minNumber: duplicate.in_transaction_id,
            minDate: priorRows[0].min_date,
            status: "posted",
            duplicate: true,
          },
        });
      }

      const po = poRows[0];
      const activePoLines = poRows.filter(
        (row) => row.po_part_status === "ACTIVE",
      );
      const poStatus = String(po.po_status || "");
      const approvedPoLines = activePoLines.filter(
        (row) => String(row.approval_status || "") === "A",
      );
      if (poStatus === "C" || !approvedPoLines.length) {
        errors.push(
          createError(
            "PO_NOT_OPEN",
            "header.poNumber",
            "PO must have at least one active line with approval status A and must not be closed",
            { po_status: "not C", approval_status: "A" },
            {
              po_status: poStatus,
              approvalStatuses: Array.from(
                new Set(activePoLines.map((row) => row.approval_status)),
              ),
            },
          ),
        );
      }
      if (String(po.po_vendor_reg_id) !== String(header.vendorCode)) {
        errors.push(
          createError(
            "PO_VENDOR_MISMATCH",
            "header.vendorCode",
            "Vendor does not match the PO vendor",
            po.po_vendor_reg_id,
            header.vendorCode,
          ),
        );
      }
      const poDateSource = po.po_full_date || po.po_insert_date;
      const poDate = moment(
        poDateSource,
        [
          "YYYY-MM-DD HH:mm:ss",
          "YYYY-MM-DD",
          "DD-MM-YYYY",
          "DD-MM-YYYY HH:mm:ss",
        ],
        true,
      );
      if (
        parsedInvoiceDate.isValid() &&
        (!poDate.isValid() || parsedInvoiceDate.isBefore(poDate, "day"))
      ) {
        errors.push(
          createError(
            "DATE_BEFORE_PO",
            "header.invoiceDate",
            "Invoice date cannot be before the PO insert date",
            poDate.isValid() ? poDate.format("DD-MM-YYYY") : "valid PO insert date",
            parsedInvoiceDate.format("DD-MM-YYYY"),
          ),
        );
      }

      const vendorRows = await invtDB.query(
        `SELECT vendor.ven_register_id, vendor.status,
                address.ven_add_gst, address.ven_state,
                vendor.ven_einvoice_status
         FROM ven_basic_detail AS vendor
         LEFT JOIN ven_address_detail AS address
           ON address.ven_id = vendor.ven_register_id
         WHERE vendor.ven_register_id = :vendorCode`,
        {
          replacements: { vendorCode: header.vendorCode },
          type: invtDB.QueryTypes.SELECT,
          transaction,
        },
      );
      if (!vendorRows.length || vendorRows[0].status !== "A") {
        errors.push(
          createError(
            "VENDOR_BLOCKED",
            "header.vendorCode",
            "Vendor is inactive or blocked",
            "active vendor",
            vendorRows.length ? vendorRows[0].status : "not found",
          ),
        );
      }
      if (
        vendorRows.length &&
        !vendorRows.some(
          (row) =>
            String(row.ven_add_gst || "").toUpperCase() ===
            String(header.gstin).trim().toUpperCase(),
        )
      ) {
        errors.push(
          createError(
            "GSTIN_NOT_VENDOR",
            "header.gstin",
            "GSTIN is not registered to the PO vendor",
            vendorRows.map((row) => row.ven_add_gst).filter(Boolean),
            header.gstin,
          ),
        );
      }
      if (errors.length) {
        await transaction.rollback();
        return res.status(422).json({ success: false, status: "error", errors });
      }

      const currentDate = moment().tz("Asia/Kolkata");
      const financialYearStart =
        currentDate.month() < 3
          ? currentDate.clone().subtract(1, "year").month(3).date(1)
          : currentDate.clone().month(3).date(1);
      if (parsedInvoiceDate.isBefore(financialYearStart, "day")) {
        errors.push(
          createError(
            "DATE_PERIOD_CLOSED",
            "header.invoiceDate",
            "Invoice date is outside the current financial year",
            `on or after ${financialYearStart.format("DD-MM-YYYY")}`,
            parsedInvoiceDate.format("DD-MM-YYYY"),
          ),
        );
        await transaction.rollback();
        return res.status(422).json({ success: false, status: "error", errors });
      }
      const currencyRows = await invtDB.query(
        `SELECT currency_id
         FROM ims_currency
         WHERE currency_id = :currency
         LIMIT 1`,
        {
          replacements: { currency: header.currency },
          type: invtDB.QueryTypes.SELECT,
          transaction,
        },
      );
      if (!currencyRows.length) {
        errors.push(
          createError(
            "CURRENCY_MISMATCH",
            "header.currency",
            "Currency is not active or is not available in IMS",
            "active IMS currency",
            header.currency,
          ),
        );
        await transaction.rollback();
        return res.status(422).json({ success: false, status: "error", errors });
      }
      const usedLines = new Set();
      const activeRmLocations = new Set();
      const activeConsumptionLocations = new Set();
      const calculated = { taxableValue: 0, cgst: 0, sgst: 0, igst: 0 };
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] || {};
        const field = `lines[${index}]`;
        const hasLineId =
          line.lineId !== undefined &&
          line.lineId !== null &&
          String(line.lineId).trim() !== "";
        if (
          (hasLineId && !Number.isInteger(Number(line.lineId))) ||
          typeof line.componentCode !== "string" ||
          line.componentCode.trim() === "" ||
          line.componentCode.length > 100 ||
          typeof line.hsn !== "string" ||
          !/^\d{4,8}$/.test(line.hsn) ||
          typeof line.location !== "string" ||
          line.location.trim() === "" ||
          line.location.length > 100 ||
          !["Y", "N"].includes(String(line.autoConsume || "").toUpperCase())
        ) {
          errors.push(
            createError(
              "FIELD_INVALID",
              field,
              "Line id, component, HSN, location, and autoConsume have invalid formats",
              {
                lineId: "integer",
                componentCode: "non-empty string up to 100 characters",
                hsn: "4 to 8 digits",
                location: "non-empty string up to 100 characters",
                autoConsume: ["Y", "N"],
              },
              line,
            ),
          );
        }
        if (
          line.remarks !== undefined &&
          (typeof line.remarks !== "string" || line.remarks.length > 1000)
        ) {
          errors.push(
            createError(
              "FIELD_INVALID",
              `${field}.remarks`,
              "Line remarks must be a string of at most 1000 characters",
              "string up to 1000 characters",
              line.remarks,
            ),
          );
        }
        const requestedComponentCode = String(line.componentCode);
        const components = await invtDB.query(
          `SELECT component_key, c_name, c_hsn, c_gst, c_is_enabled
           FROM components
           WHERE component_key = :componentCode
              OR ID = :componentCode
              OR c_part_no = :componentCode
              OR c_new_part_no = :componentCode
           ORDER BY (component_key = :componentCode) DESC,
                    (ID = :componentCode) DESC
           LIMIT 1`,
          {
            replacements: { componentCode: requestedComponentCode },
            type: invtDB.QueryTypes.SELECT,
            transaction,
          },
        );
        const component = components[0];
        if (!component || component.c_is_enabled !== "Y") {
          errors.push({
            code: "LINE_NOT_ON_PO",
            field: `${field}.componentCode`,
            message: `Component "${
              component && component.c_name
                ? component.c_name
                : "Unknown component"
            }" is not active or could not be found.`,
          });
          continue;
        }

        const matchingPoLines = activePoLines.filter(
          (candidate) =>
            String(candidate.resolved_component_key || candidate.po_part_no) ===
              String(component.component_key) &&
            (!hasLineId || String(candidate.ID) === String(line.lineId)),
        );
        const poLine =
          matchingPoLines.length === 1 ? matchingPoLines[0] : null;
        if (
          !poLine ||
          usedLines.has(String(poLine ? poLine.ID : line.lineId))
        ) {
          const poComponentKeys = Array.from(
            new Set(
              activePoLines.map((row) =>
                String(row.resolved_component_key || row.po_part_no),
              ),
            ),
          );
          const poComponents = poComponentKeys.length
            ? await invtDB.query(
                `SELECT component_key, ID, c_name
                 FROM components
                 WHERE component_key IN (:componentKeys)
                    OR ID IN (:componentKeys)`,
                {
                  replacements: { componentKeys: poComponentKeys },
                  type: invtDB.QueryTypes.SELECT,
                  transaction,
                },
              )
            : [];
          const componentNameByCode = new Map();
          poComponents.forEach((poComponent) => {
            const name = String(poComponent.c_name || "Unknown component");
            componentNameByCode.set(String(poComponent.component_key), name);
            componentNameByCode.set(String(poComponent.ID), name);
          });
          const poComponentNames = Array.from(
            new Set(
              activePoLines.map(
                (row) =>
                  componentNameByCode.get(
                    String(row.resolved_component_key || row.po_part_no),
                  ) || "Unknown component",
              ),
            ),
          );
          const componentIsOnPo = activePoLines.some(
            (row) =>
              String(row.resolved_component_key || row.po_part_no) ===
              String(component.component_key),
          );
          const message = componentIsOnPo
            ? `Component "${component.c_name || "Unknown component"}" appears on this PO, but a unique PO line could not be identified.`
            : `Component "${component.c_name || "Unknown component"}" is not on this PO. PO component(s): ${poComponentNames
                .map((name) => `"${name}"`)
                .join(", ")}.`;
          errors.push({
            code: "LINE_NOT_ON_PO",
            field: `${field}.componentCode`,
            message,
          });
          continue;
        }
        line.lineId = poLine.ID;
        line.componentCode = component.component_key;
        if (String(poLine.approval_status || "") !== "A") {
          errors.push(
            createError(
              "PO_NOT_OPEN",
              `${field}.lineId`,
              "The requested PO line is not approved",
              "approval_status A",
              poLine.approval_status,
            ),
          );
          continue;
        }
        usedLines.add(String(line.lineId));
        const qty = Number(line.quantity);
        const rate = Number(line.rate);
        const pending = Number(poLine.po_pending_qty);
        if (!Number.isFinite(pending) || pending < 0) {
          errors.push(
            createError("QTY_INVALID", `${field}.quantity`, "PO pending quantity is invalid", "pending quantity >= 0", poLine.po_pending_qty),
          );
        } else if (!hasNumericValue(line.quantity) || qty <= 0) {
          errors.push(
            createError("QTY_INVALID", `${field}.quantity`, "Quantity must be greater than zero", "> 0", line.quantity),
          );
        } else if (qty > pending) {
          errors.push(
            createError("QTY_EXCEEDS_PENDING", `${field}.quantity`, "Quantity exceeds PO pending quantity", pending, qty),
          );
        }
        const poRate = Number(poLine.po_order_rate);
        if (
          !hasNumericValue(line.rate) ||
          rate < 0 ||
          !Number.isFinite(poRate) ||
          Math.abs(rate - poRate) > Math.abs(poRate) * 0.005
        ) {
          errors.push(
            createError("RATE_OUT_OF_TOLERANCE", `${field}.rate`, "Rate is outside the 0.5% PO tolerance", poLine.po_order_rate, line.rate),
          );
        }
        if (
          !hasNumericValue(line.gstRate) ||
          !Number.isFinite(Number(poLine.po_gstrate)) ||
          Math.abs(Number(line.gstRate) - Number(poLine.po_gstrate)) >
            0.000001 ||
          String(header.currency) !== String(poLine.po_currency) ||
          (Number(header.exchangeRate) !== Number(poLine.po_exchange || 1) &&
            String(poLine.po_currency) !== "364907247") ||
          (String(poLine.po_currency) === "364907247" &&
            Number(header.exchangeRate) !== 1)
        ) {
          errors.push(
            createError(
              String(header.currency) !== String(poLine.po_currency) ||
              (Number(header.exchangeRate) !== Number(poLine.po_exchange || 1) &&
                String(poLine.po_currency) !== "364907247") ||
              (String(poLine.po_currency) === "364907247" &&
                Number(header.exchangeRate) !== 1)
                ? "CURRENCY_MISMATCH"
                : "GST_RATE_MISMATCH",
              `${field}.gstRate/exchangeRate`,
              "Currency and GST rate must match the PO line",
              {
                currency: poLine.po_currency,
                exchangeRate: poLine.po_exchange,
                gstRate: poLine.po_gstrate,
              },
              {
                currency: header.currency,
                exchangeRate: header.exchangeRate,
                gstRate: line.gstRate,
              },
            ),
          );
        }
        const receivedHsn = String(line.hsn).replace(/\D/g, "");
        const poHsn = String(poLine.po_hsncode || "").replace(/\D/g, "");
        if (receivedHsn !== poHsn) {
          errors.push(
            createError(
              "HSN_MISMATCH",
              `${field}.hsn`,
              "HSN must match the PO",
              poLine.po_hsncode,
              line.hsn,
            ),
          );
        }
        if (
          hasNumericValue(component.c_gst) &&
          Math.abs(Number(line.gstRate) - Number(component.c_gst)) > 0.000001
        ) {
          errors.push(
            createError(
              "GST_RATE_MISMATCH",
              `${field}.gstRate`,
              "GST rate must match the item master",
              component.c_gst,
              line.gstRate,
            ),
          );
        }
        const locationRows = await invtDB.query(
          `SELECT location_key, loc_name
           FROM location_main
           WHERE location_key = :location
             AND company_branch = :site
             AND loc_status = 'ACTIVE'
             AND loc_type = '1'
             AND loc_for = 'INVT'
           LIMIT 1`,
          {
            replacements: { location: line.location, site: req.site },
            type: invtDB.QueryTypes.SELECT,
            transaction,
          },
        );
        if (!locationRows.length) {
          const namedLocations = await invtDB.query(
            `SELECT loc_name
             FROM location_main
             WHERE location_key = :location
             LIMIT 1`,
            {
              replacements: { location: line.location },
              type: invtDB.QueryTypes.SELECT,
              transaction,
            },
          );
          errors.push({
            code: "LOCATION_INVALID",
            field: `${field}.location`,
            message: `Location "${
              namedLocations[0] && namedLocations[0].loc_name
                ? namedLocations[0].loc_name
                : "Unknown location"
            }" must be active for ${req.site}.`,
          });
        } else {
          activeRmLocations.add(String(line.location));
        }

        const taxable = Number(line.taxableValue);
        const expectedTaxable = qty * rate;
        const gstRate = Number(line.gstRate);
        const expectedTax = money2((taxable * gstRate) / 100);
        const localSupply = intraState;
        const expectedCgst = localSupply ? money2(expectedTax / 2) : 0;
        const expectedSgst = localSupply ? money2(expectedTax - expectedCgst) : 0;
        const expectedIgst = localSupply ? 0 : expectedTax;
        if (
          !hasNumericValue(line.taxableValue) ||
          !Number.isFinite(taxable) ||
          taxable < 0 ||
          money2(taxable) !== money2(expectedTaxable)
        ) {
          errors.push(
            createError("AMOUNT_MISMATCH", `${field}.taxableValue`, "Taxable value must equal quantity times rate", money2(expectedTaxable), line.taxableValue),
          );
        }
        if (
          !hasNumericValue(line.cgst) ||
          !hasNumericValue(line.sgst) ||
          !hasNumericValue(line.igst) ||
          money2(Number(line.cgst)) !== expectedCgst ||
          money2(Number(line.sgst)) !== expectedSgst ||
          money2(Number(line.igst)) !== expectedIgst
        ) {
          errors.push(
            createError("TAX_MISMATCH", `${field}.cgst/sgst/igst`, "Line tax does not match taxable value and GST type", { cgst: expectedCgst, sgst: expectedSgst, igst: expectedIgst }, { cgst: line.cgst, sgst: line.sgst, igst: line.igst }),
          );
        }
        calculated.taxableValue += Number.isFinite(taxable) ? taxable : 0;
        calculated.cgst += Number(line.cgst) || 0;
        calculated.sgst += Number(line.sgst) || 0;
        calculated.igst += Number(line.igst) || 0;
        if (String(line.autoConsume || "N").toUpperCase() === "Y") {
          if (!line.autoConsumeLocation) {
            errors.push(
              createError("FIELD_INVALID", `${field}.autoConsumeLocation`, "Destination is required for auto-consume", "active location", line.autoConsumeLocation),
            );
          } else {
            const autoLocation = await invtDB.query(
              `SELECT location_key, loc_name
               FROM location_main
               WHERE location_key = :location
                 AND loc_status = 'ACTIVE'
               LIMIT 1`,
              {
                replacements: {
                  location: line.autoConsumeLocation,
                },
                type: invtDB.QueryTypes.SELECT,
                transaction,
              },
            );
            if (!autoLocation.length) {
              const namedLocations = await invtDB.query(
                `SELECT loc_name
                 FROM location_main
                 WHERE location_key = :location
                 LIMIT 1`,
                {
                  replacements: { location: line.autoConsumeLocation },
                  type: invtDB.QueryTypes.SELECT,
                  transaction,
                },
              );
              errors.push({
                code: "LOCATION_INVALID",
                field: `${field}.autoConsumeLocation`,
                message: `Auto-consume location "${
                  namedLocations[0] && namedLocations[0].loc_name
                    ? namedLocations[0].loc_name
                    : "Unknown location"
                }" must be active for ${req.site}.`,
              });
            } else {
              activeConsumptionLocations.add(
                String(line.autoConsumeLocation),
              );
            }
          }
        } else if (
          line.autoConsume !== undefined &&
          String(line.autoConsume).toUpperCase() !== "N"
        ) {
          errors.push(
            createError("FIELD_INVALID", `${field}.autoConsume`, "autoConsume must be Y or N", ["Y", "N"], line.autoConsume),
          );
        }
      }

      const totals = header.totals || {};
      ["taxableValue", "cgst", "sgst", "igst", "roundOff", "invoiceTotal"].forEach(
        (name) => {
          if (!Number.isFinite(Number(totals[name]))) {
            errors.push(
              createError("FIELD_INVALID", `header.totals.${name}`, `${name} must be a number`, "number", totals[name]),
            );
          }
        },
      );
      const roundOff = Number(totals.roundOff) || 0;
      const expectedInvoiceTotal =
        calculated.taxableValue +
        calculated.cgst +
        calculated.sgst +
        calculated.igst +
        roundOff;
      const hasUnmatchedPoLine = errors.some(
        (error) => error.code === "LINE_NOT_ON_PO",
      );
      if (!hasUnmatchedPoLine) {
        if (
          money2(Number(totals.taxableValue)) !==
            money2(calculated.taxableValue) ||
          money2(Number(totals.cgst)) !== money2(calculated.cgst) ||
          money2(Number(totals.sgst)) !== money2(calculated.sgst) ||
          money2(Number(totals.igst)) !== money2(calculated.igst)
        ) {
          errors.push(
            createError(
              "AMOUNT_MISMATCH",
              "header.totals",
              "Header totals must match line totals",
              calculated,
              totals,
            ),
          );
        }
        if (
          Math.abs(roundOff) > 1 ||
          money2(Number(totals.invoiceTotal)) !==
            money2(expectedInvoiceTotal)
        ) {
          errors.push(
            createError(
              "TOTAL_MISMATCH",
              "header.totals.invoiceTotal",
              "Invoice total must equal line totals plus round-off, which cannot exceed 1.00",
              money2(expectedInvoiceTotal),
              totals.invoiceTotal,
            ),
          );
        }
      }

      const [rmLocationAllotments, consumptionLocationAllotments] =
        await Promise.all([
          invtDB.query(
            `SELECT locations, branch_locations
             FROM location_allotted
             WHERE loc_all_key = '20220212103028'
             LIMIT 1`,
            { type: invtDB.QueryTypes.SELECT, transaction },
          ),
          invtDB.query(
            `SELECT locations
             FROM location_allotted
             WHERE loc_all_key = '20220913142318'
             LIMIT 1`,
            { type: invtDB.QueryTypes.SELECT, transaction },
          ),
        ]);
      let rmLocationCsv =
        rmLocationAllotments.length ? rmLocationAllotments[0].locations : "";
      if (
        rmLocationAllotments.length &&
        rmLocationAllotments[0].branch_locations
      ) {
        try {
          const branchLocations = JSON.parse(
            rmLocationAllotments[0].branch_locations,
          );
          rmLocationCsv = branchLocations[req.site] || rmLocationCsv;
        } catch (error) {
          errors.push({
            code: "LOCATION_INVALID",
            field: "lines.location",
            message:
              "Material In location configuration is invalid; contact the administrator.",
          });
        }
      }
      const toLocationSet = (csv) =>
        new Set(
          String(csv || "")
            .split(",")
            .map((location) => location.trim())
            .filter(Boolean),
        );
      const allowedRmLocations = toLocationSet(rmLocationCsv);
      const allowedConsumptionLocations = toLocationSet(
        consumptionLocationAllotments.length
          ? consumptionLocationAllotments[0].locations
          : "",
      );
      const hasConsumptionLines = lines.some(
        (line) => String(line.autoConsume || "N").toUpperCase() === "Y",
      );
      const locationKeysToName = Array.from(
        new Set([
          ...allowedRmLocations,
          ...allowedConsumptionLocations,
          ...lines.flatMap((line) =>
            [line.location, line.autoConsumeLocation]
              .filter(Boolean)
              .map(String),
          ),
        ]),
      );
      const namedLocations = locationKeysToName.length
        ? await invtDB.query(
            `SELECT location_key, loc_name
             FROM location_main
             WHERE location_key IN (:locationKeys)`,
            {
              replacements: { locationKeys: locationKeysToName },
              type: invtDB.QueryTypes.SELECT,
              transaction,
            },
          )
        : [];
      const locationNameByKey = new Map(
        namedLocations.map((location) => [
          String(location.location_key),
          String(location.loc_name || "Unknown location").trim(),
        ]),
      );
      if (!allowedRmLocations.size) {
        errors.push({
          code: "LOCATION_INVALID",
          field: "lines.location",
          message:
            "Material In locations are not configured for this site; contact the administrator.",
        });
      }
      if (hasConsumptionLines && !allowedConsumptionLocations.size) {
        errors.push({
          code: "LOCATION_INVALID",
          field: "lines.autoConsumeLocation",
          message:
            "Consumption locations are not configured; contact the administrator.",
        });
      }
      lines.forEach((line, index) => {
        const rmLocation = String(line.location || "");
        if (
          activeRmLocations.has(rmLocation) &&
          allowedRmLocations.size &&
          !allowedRmLocations.has(rmLocation)
        ) {
          errors.push({
            code: "LOCATION_INVALID",
            field: `lines[${index}].location`,
            message: `Location "${
              locationNameByKey.get(rmLocation) || "Unknown location"
            }" is not allowed for Material In.`,
          });
        }
        const consumptionLocation = String(line.autoConsumeLocation || "");
        if (
          activeConsumptionLocations.has(consumptionLocation) &&
          allowedConsumptionLocations.size &&
          !allowedConsumptionLocations.has(consumptionLocation)
        ) {
          errors.push({
            code: "LOCATION_INVALID",
            field: `lines[${index}].autoConsumeLocation`,
            message: `Consumption location "${
              locationNameByKey.get(consumptionLocation) ||
              "Unknown location"
            }" is not allowed.`,
          });
        }
      });

      const hasInvoiceNames = Object.prototype.hasOwnProperty.call(
        req.body,
        "invoices",
      );
      const suppliedInvoiceNames =
        typeof req.body.invoices === "string"
          ? req.body.invoices
              .split(",")
              .map((fileName) => fileName.trim())
              .filter(Boolean)
          : [];
      if (suppliedInvoiceNames.length > 10) {
        errors.push(
          createError(
            "ATTACHMENT_INVALID",
            "invoices",
            "No more than 10 invoice filenames are allowed",
            "up to 10 filenames",
            suppliedInvoiceNames.length,
          ),
        );
      }
      if (hasInvoiceNames && typeof req.body.invoices !== "string") {
        errors.push(
          createError(
            "ATTACHMENT_INVALID",
            "invoices",
            "invoices must be a comma-separated list of previously uploaded filenames",
            "comma-separated filenames",
            req.body.invoices,
          ),
        );
      }
      if (!suppliedInvoiceNames.length) {
        errors.push(
          createError("ATTACHMENT_MISSING", "invoices", "At least one previously uploaded invoice filename is required", "comma-separated filename(s)", req.body.invoices),
        );
      }
      suppliedInvoiceNames.forEach((fileName, index) => {
        const extension = path.extname(fileName).toLowerCase();
        if (
          path.basename(fileName) !== fileName ||
          /[\u0000-\u001f]/.test(fileName) ||
          ![".pdf", ".jpg", ".jpeg", ".png"].includes(extension)
        ) {
          errors.push(
            createError(
              "ATTACHMENT_INVALID",
              `invoices[${index}]`,
              "Invoice filename must be a basename with a PDF, JPG, JPEG, or PNG extension",
              "invoice filename without a path",
              fileName,
            ),
          );
        }
      });

      if (errors.length) {
        await transaction.rollback();
        return res.status(422).json({ success: false, status: "error", errors });
      }
      invoiceFiles = suppliedInvoiceNames;

      const numbering = await invtDB.query(
        `SELECT prefix, session, suffix, number_length_limit
         FROM ims_numbering
         WHERE for_number = 'MIN'
         FOR UPDATE`,
        { type: invtDB.QueryTypes.SELECT, transaction },
      );
      if (!numbering.length) {
        throw new Error("MIN numbering is not configured");
      }
      const nextSuffix = Number(numbering[0].suffix) + 1;
      const minNumber = `${numbering[0].prefix}/${numbering[0].session}/${String(
        nextSuffix,
      ).padStart(Number(numbering[0].number_length_limit), "0")}`;
      const existingMinNumber = await invtDB.query(
        `SELECT transaction_id
         FROM transaction_ids
         WHERE transaction_id = :minNumber
         LIMIT 1
         FOR UPDATE`,
        {
          replacements: { minNumber },
          type: invtDB.QueryTypes.SELECT,
          transaction,
        },
      );
      if (existingMinNumber.length) {
        throw new Error(`Generated MIN number already exists: ${minNumber}`);
      }
      const minDate = moment().tz("Asia/Kolkata");
      const insertDate = minDate.format("YYYY-MM-DD HH:mm:ss");

      const vendor = vendorRows[0];
      const gstType = String(header.gstType).toUpperCase() === "L" ? "L" : "I";
      const helper = require("../../../helper/helper");
      const outTransactionId = helper.getUniqueNumber();
      for (const line of lines) {
        const poLine = activePoLines.find(
          (row) => String(row.ID) === String(line.lineId),
        );
        await invtDB.query(
          `UPDATE po_purchase_req
           SET po_pending_qty = po_pending_qty - :quantity,
               po_inward_qty = COALESCE(po_inward_qty, 0) + :quantity
           WHERE ID = :lineId
             AND company_branch = :site
             AND po_pending_qty >= :quantity`,
          {
            replacements: {
              quantity: Number(line.quantity),
              lineId: poLine.ID,
              site: req.site,
            },
            type: invtDB.QueryTypes.UPDATE,
            transaction,
          },
        );
        const updateCount = await invtDB.query(
          "SELECT ROW_COUNT() AS affectedRows",
          { type: invtDB.QueryTypes.SELECT, transaction },
        );
        if (Number(updateCount[0].affectedRows) !== 1) {
          throw new Error(`PO pending quantity changed for line ${poLine.ID}`);
        }
        await invtDB.query(
          `INSERT INTO rm_location
             (manual_mfg_code, in_module, in_vendor_addr, in_vendor_branch,
              company_branch, currency_type, exchange_rate, in_gst_cgst,
              in_gst_sgst, in_gst_igst, in_hsn_code, vendor_type,
              components_id, in_po_rate, qty, loc_in, any_remark,
              insert_date, insert_by, in_transaction_id,
              in_po_transaction_id, in_po_invoice_id, invoice_date,
              trans_type, in_vendor_name, in_gst_rate, in_gst_type,
              is_auto_cons, rm_loc_project_id, rm_loc_cost_center,
              eInv_applicability, ackwlg_irn, qr_status)
           VALUES
             (:manualMfgCode, 'IN-PO', :vendorAddress, :vendorBranch,
              :site, :currency, :exchangeRate, :cgst,
              :sgst, :igst, :hsn, :vendorType,
              :componentCode, :rate, :quantity, :location, :remarks,
              :insertDate, :insertBy, :minNumber,
              :poNumber, :invoiceNumber, :invoiceDate,
              'INWARD', :vendorCode, :gstRate, :gstType,
              'N', :project, :costCenter,
              :eInvoiceStatus, :irn, :qrStatus)`,
          {
            replacements: {
              manualMfgCode: line.manualMfgCode || "--",
              vendorAddress: poLine.po_vendor_address || "--",
              vendorBranch: poLine.po_ven_add_id || "--",
              site: req.site,
              currency: poLine.po_currency,
              exchangeRate:
                String(poLine.po_currency) === "364907247"
                  ? 1
                  : Number(header.exchangeRate),
              cgst: Number(line.cgst),
              sgst: Number(line.sgst),
              igst: Number(line.igst),
              hsn: line.hsn,
              vendorType: poLine.po_vendor_type || "v01",
              componentCode: line.componentCode,
              rate: Number(line.rate),
              quantity: Number(line.quantity),
              location: line.location,
              remarks: String(line.remarks || header.remarks || "--").slice(
                0,
                1000,
              ),
              insertDate,
              insertBy: apiCreator,
              minNumber,
              poNumber: header.poNumber,
              invoiceNumber: header.invoiceNumber,
              invoiceDate: header.invoiceDate,
              vendorCode: header.vendorCode,
              gstRate: Number(line.gstRate),
              gstType,
              project: poLine.po_project_name || "--",
              costCenter: poLine.po_cost_center || "--",
              eInvoiceStatus: vendor.ven_einvoice_status || "N",
              irn: header.irn || "--",
              qrStatus: header.qrScan || "--",
            },
            type: invtDB.QueryTypes.INSERT,
            transaction,
          },
        );

        if (String(line.autoConsume || "N").toUpperCase() === "Y") {
          const { rate: existingRate, qty: existingQty } =
            await require("../../../helper/utils/newAvgRate").newWeightedAverageRate(
              line.componentCode,
              null,
              null,
              true,
              invtDB,
              transaction,
            );
          const quantity = Number(line.quantity);
          const autoConsumeRate =
            existingQty + quantity > 0
              ? (existingQty * existingRate + quantity * Number(line.rate)) /
                (existingQty + quantity)
              : Number(line.rate);
          await invtDB.query(
            `INSERT INTO rm_location
               (company_branch, trans_type, components_id, loc_in, loc_out,
                qty, insert_date, insert_by, in_transaction_id,
                out_transaction_id, is_auto_cons, any_remark, in_po_rate)
             VALUES
               (:site, 'ISSUE', :componentCode, :destination, :source,
                :quantity, :insertDate, :insertBy, :minNumber,
                :outTransactionId, 'Y', :remarks, :rate)`,
            {
              replacements: {
                site: req.site,
                componentCode: line.componentCode,
                destination: line.autoConsumeLocation,
                source: line.location,
                quantity,
                insertDate: minDate
                  .clone()
                  .add(1, "seconds")
                  .format("YYYY-MM-DD HH:mm:ss"),
                insertBy: apiCreator,
                minNumber,
                outTransactionId,
                remarks: String(line.remarks || header.remarks || "--").slice(
                  0,
                  1000,
                ),
                rate: Number(autoConsumeRate.toFixed(10)),
              },
              type: invtDB.QueryTypes.INSERT,
              transaction,
            },
          );
        }
      }

      for (const fileName of invoiceFiles) {
        await invtDB.query(
          `INSERT INTO ims_min_invoices
             (min_inv_file, min_inv_by, min_inv_dt, min_min_id)
           VALUES (:fileName, :insertBy, :insertDate, :minNumber)`,
          {
            replacements: {
              fileName,
              insertBy: apiCreator,
              insertDate,
              minNumber,
            },
            type: invtDB.QueryTypes.INSERT,
            transaction,
          },
        );
      }
      await invtDB.query(
        `UPDATE ims_numbering
         SET suffix = suffix + 1
         WHERE for_number = 'MIN'`,
        { type: invtDB.QueryTypes.UPDATE, transaction },
      );
      await invtDB.query(
        `INSERT INTO transaction_ids (transaction_id, module_type)
         VALUES (:minNumber, 'MIN-PO')`,
        {
          replacements: { minNumber },
          type: invtDB.QueryTypes.INSERT,
          transaction,
        },
      );
      await invtDB.query(
        `INSERT INTO po_status_log
           (po_id, min_no, po_log_status, po_log_remark,
            insert_dt, insert_time, insert_by)
         VALUES (:poNumber, :minNumber, '--', :approverRemark,
                 :insertDate, :insertTime, :insertBy)`,
        {
          replacements: {
            poNumber: header.poNumber,
            minNumber,
            approverRemark: `Approved by API caller: ${header.approver}`.slice(
              0,
              250,
            ),
            insertDate: minDate.format("YYYY-MM-DD"),
            insertTime: minDate.format("HH:mm:ss"),
            insertBy: apiCreator,
          },
          type: invtDB.QueryTypes.INSERT,
          transaction,
        },
      );
      const responseTotals = {
        taxableValue: money2(calculated.taxableValue),
        cgst: money2(calculated.cgst),
        sgst: money2(calculated.sgst),
        igst: money2(calculated.igst),
        roundOff: money2(roundOff),
        invoiceTotal: money2(expectedInvoiceTotal),
      };
      await transaction.commit();
      return res.status(201).json({
        success: true,
        status: "success",
        data: {
          minNumber,
          minDate: insertDate,
          status: "posted",
          totals: responseTotals,
        },
      });
    } catch (error) {
      if (transaction && !transaction.finished) await transaction.rollback();
      console.error("MIN PO automation create failed:", error);
      return res.status(500).json({
        success: false,
        status: "error",
        code: "MATERIAL_IN_CREATE_FAILED",
        message: "Material In could not be created; all database changes were rolled back",
      });
    }
  },
);

module.exports = router;