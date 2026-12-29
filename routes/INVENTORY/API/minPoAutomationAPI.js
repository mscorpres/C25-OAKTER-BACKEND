const express = require("express");
const moment = require("moment-timezone");
const router = express.Router();
const { invtDB, otherDB } = require("../../../config/db/connection");

const validateApiToken = async (req, res, next) => {
  const authorization = req.get("Authorization");
  if (!authorization || !authorization.startsWith("Bearer ")) {
    return res.status(401).json({
      success: false,
      status: "error",
      message: "A valid bearer token is required",
    });
  }

  try {
    const tokens = await otherDB.query(
      `SELECT client_code
       FROM tbl_api_tokens
       WHERE token = :token AND expires_at > :currentTime
       LIMIT 1`,
      {
        replacements: {
          token: authorization.slice(7),
          currentTime: moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss"),
        },
        type: otherDB.QueryTypes.SELECT,
      },
    );

    if (!tokens.length) {
      return res.status(401).json({
        success: false,
        status: "error",
        message: "Invalid or expired API token",
      });
    }

    req.apiClientCode = tokens[0].client_code;
    return next();
  } catch (error) {
    console.error("MIN PO API token validation failed:", error);
    return res.status(500).json({
      success: false,
      status: "error",
      message: "Unable to validate API token",
    });
  }
};

const validateSite = (req, res, next) => {
  const site = req.query.site;
  const authorizedBranch = req.get("company-branch");

  if (!site || !authorizedBranch) {
    return res.status(400).json({
      success: false,
      status: "error",
      message: "site query parameter and company-branch header are required",
    });
  }

  if (String(site) !== String(authorizedBranch) || site === "0") {
    return res.status(403).json({
      success: false,
      status: "error",
      message: "The requested site must match the company-branch header",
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
  invoiceNumber.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();

router.get(
  "/min-po-automation/po",
  // validateApiToken,
  validateSite,
  async (req, res) => {
    if (!requiredQuery(req, res, ["poNumber"])) return;

    try {
      const rows = await invtDB.query(
        `SELECT
           po.ID AS line_id,
           po.po_transaction,
           po.po_full_date,
           po.po_status,
           po.approval_status,
           po.po_vendor_reg_id,
           vendor.ven_name,
           po.po_cost_center,
           cost_center.cost_center_name,
           cost_center.cost_center_short_name,
           po.po_project_name,
           project.project_description,
           po.po_part_no,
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
           ON component.component_key = po.po_part_no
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
          AND receipts.components_id = po.po_part_no
         WHERE po.company_branch = :site
           AND po.po_transaction = :poNumber
           AND po.po_part_status = 'ACTIVE'
         ORDER BY po.ID`,
        {
          replacements: { site: req.site, poNumber: req.query.poNumber.trim() },
          type: invtDB.QueryTypes.SELECT,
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
      const poStatus =
        first.po_status === "C"
          ? "cancelled"
          : first.approval_status === "A"
            ? "open"
            : "on_hold";
      return res.json({
        success: true,
        status: "success",
        data: {
          site: req.site,
          poNumber: first.po_transaction,
          date: first.po_full_date,
          status: poStatus,
          vendorCode: first.po_vendor_reg_id,
          vendorName: first.ven_name,
          costCenter: first.po_cost_center,
          costCenterName: first.cost_center_name,
          projectCode: first.po_project_name,
          projectDescription: first.project_description,
          lines: rows.map((row) => {
            const orderedQty = Number(row.po_order_qty) || 0;
            const receivedQty = Number(row.received_qty) || 0;
            return {
              lineId: row.line_id,
              componentCode: row.po_part_no,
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
              discount: null,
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
  // validateApiToken,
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
      const allotments = await invtDB.query(
        `SELECT locations, branch_locations
         FROM location_allotted
         WHERE loc_all_key = :locationKey
         LIMIT 1`,
        {
          replacements: { locationKey: "20220212151405" },
          type: invtDB.QueryTypes.SELECT,
        },
      );

      if (!allotments.length) {
        return res.status(500).json({
          success: false,
          status: "error",
          code: "LOCATION_CONFIG_NOT_FOUND",
          message: "Material In location allow-list is not configured",
        });
      }

      let allowedLocationCsv = allotments[0].locations || "";
      if (allotments[0].branch_locations) {
        let branchLocations;
        try {
          branchLocations = JSON.parse(allotments[0].branch_locations);
        } catch (error) {
          return res.status(500).json({
            success: false,
            status: "error",
            code: "LOCATION_CONFIG_INVALID",
            message: "Material In branch location allow-list is invalid",
          });
        }
        allowedLocationCsv =
          branchLocations[req.site] || allowedLocationCsv;
      }

      const allowedLocationKeys = allowedLocationCsv
        .split(",")
        .map((key) => key.trim())
        .filter(Boolean);
      if (!allowedLocationKeys.length) {
        return res.json({
          success: true,
          status: "success",
          data: {
            site: req.site,
            componentCode: req.query.componentCode || null,
            componentSpecificRestrictionsAvailable: false,
            locations: [],
          },
        });
      }

      const locations = await invtDB.query(
        `SELECT location_key, loc_name, loc_type, loc_for
         FROM location_main
         WHERE company_branch = :site
           AND loc_status = 'ACTIVE'
           AND loc_type = '1'
           AND location_key IN (:locationKeys)
         ORDER BY loc_name`,
        {
          replacements: {
            site: req.site,
            locationKeys: allowedLocationKeys,
          },
          type: invtDB.QueryTypes.SELECT,
        },
      );

      return res.json({
        success: true,
        status: "success",
        data: {
          site: req.site,
          componentCode: req.query.componentCode || null,
          componentSpecificRestrictionsAvailable: false,
          locations: locations.map((location) => ({
            code: location.location_key,
            name: location.loc_name,
            type: location.loc_type,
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
  validateApiToken,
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

    const parsedDate = moment(req.query.invoiceDate, "YYYY-MM-DD", true);
    if (!parsedDate.isValid()) {
      return res.status(400).json({
        success: false,
        status: "error",
        code: "FIELD_INVALID",
        message: "invoiceDate must use ISO format YYYY-MM-DD",
      });
    }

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
            invoiceDate: parsedDate.format("YYYY-MM-DD"),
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
            date: row.insert_date,
            status: "posted",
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
          minDate: first.insert_date,
          status: lines.every((line) => line.is_reversed === "Y")
            ? "cancelled"
            : lines.some((line) => line.is_reversed === "Y")
              ? "partially_reversed"
              : "posted",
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
            reversed: line.is_reversed === "Y",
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

module.exports = router;