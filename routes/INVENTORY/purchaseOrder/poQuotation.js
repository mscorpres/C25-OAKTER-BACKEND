// Without-BOM PR: collect quotations from up to 3 vendors and mail them, with every
// attachment, to the approvers in config/poQuotationApprovers.json (step 1). The approver
// picks a vendor from the mail; the normal PR is then created for that vendor and shows
// in Requested PR for normal PR approval (step 2).
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const auth = require("../../../middleware/auth");
const poPermission = require("../../../middleware/poPermission");
const { invtDB, otherDB } = require("../../../config/db/connection");
const poRouter = require("./po");

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, "../../../uploads/POQuotations");
const APPROVER_CONFIG = path.join(__dirname, "../../../config/poQuotationApprovers.json");
const MAX_VENDORS = 3;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) =>
      cb(null, `QT-${Date.now()}-${Math.floor(Math.random() * 9000 + 1000)}${path.extname(file.originalname)}`),
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
});

const fail = (res, message, extra = {}) =>
  res.json({ success: false, status: "error", message, ...extra });

const parseJSON = (val, fallback) => {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "object") return val;
  try {
    return JSON.parse(val);
  } catch (e) {
    return fallback;
  }
};

// Approvers are read on every request so the file can be edited without a restart.
const getApproverEmails = () => {
  try {
    const cfg = JSON.parse(fs.readFileSync(APPROVER_CONFIG, "utf8"));
    return (cfg.approver_emails || [])
      .map((e) => String(e).trim().toLowerCase())
      .filter(Boolean);
  } catch (e) {
    console.error("poQuotationApprovers.json could not be read:", e.message);
    return [];
  }
};

const removeUploaded = (files) => {
  (files || []).forEach((f) => {
    try {
      fs.unlinkSync(f.path);
    } catch (e) {}
  });
};

const toNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const rowValue = (payload, rates) =>
  (payload.component || []).reduce(
    (sum, _c, i) => sum + toNumber(payload.qty?.[i]) * toNumber(rates?.[i]),
    0
  );

// CREATE: header + components (payload) + vendors with rates and one attachment each
router.post(
  "/quotation/create",
  [auth.isAuthorized, upload.any(), poPermission.checkPOPermission("create")],
  async (req, res) => {
    const files = req.files || [];
    try {
      const payload = parseJSON(req.body.payload, null);
      const vendors = parseJSON(req.body.vendors, []);

      if (!payload || !Array.isArray(payload.component) || payload.component.length === 0) {
        removeUploaded(files);
        return fail(res, "Please add at least one component");
      }
      if (!payload.pocostcenter) {
        removeUploaded(files);
        return fail(res, "Please select the cost center");
      }
      if (!Array.isArray(vendors) || vendors.length === 0 || vendors.length > MAX_VENDORS) {
        removeUploaded(files);
        return fail(res, `Please add between 1 and ${MAX_VENDORS} vendors`);
      }

      const lineCount = payload.component.length;
      const seen = new Set();
      for (let v = 0; v < vendors.length; v++) {
        const ven = vendors[v];
        const label = ven.vendor_name || `Vendor ${v + 1}`;
        if (!ven.vendor_code || !ven.vendor_branch) {
          removeUploaded(files);
          return fail(res, `${label}: please select vendor and branch`);
        }
        const key = `${ven.vendor_code}|${ven.vendor_branch}`;
        if (seen.has(key)) {
          removeUploaded(files);
          return fail(res, `${label} is added more than once`);
        }
        seen.add(key);
        if (!Array.isArray(ven.rates) || ven.rates.length !== lineCount) {
          removeUploaded(files);
          return fail(res, `${label}: please enter a rate for every item`);
        }
        if (ven.rates.some((r) => !(toNumber(r) > 0))) {
          removeUploaded(files);
          return fail(res, `${label}: every rate must be greater than 0`);
        }
        if (!files.find((f) => f.fieldname === `file_${v}`)) {
          removeUploaded(files);
          return fail(res, `${label}: please attach the quotation`);
        }
      }

      // Same check createPO does later, so the creator finds out now and not at approval time
      const team = await otherDB.query(
        "SELECT ID FROM ims_po_team WHERE ims_po_team_member = :raise_by AND po_cost_center = :cost_center LIMIT 1",
        {
          replacements: { raise_by: payload.po_raise_by, cost_center: payload.pocostcenter },
          type: otherDB.QueryTypes.SELECT,
        }
      );
      if (team.length === 0) {
        removeUploaded(files);
        return fail(res, "'PO Raise By' user is not assigned to any team for the cost center to raise PO");
      }

      const approvers = getApproverEmails();
      if (!approvers.length) {
        removeUploaded(files);
        return fail(res, "No quotation approver configured. Please contact administrator.");
      }

      const session = helper.generateTxnSession();
      const now = moment().format("YYYY-MM-DD HH:mm:ss");
      const token = crypto.randomBytes(24).toString("hex");
      const t = await invtDB.transaction();
      let quotationId;
      try {
        const [insertId] = await invtDB.query(
          "INSERT INTO po_quotation (company_branch, txn_session, project_name, cost_center, raise_by, status, payload, action_token, insert_by, insert_dt) VALUES (:branch, :session, :project, :cc, :raise_by, 'PENDING', :payload, :token, :by, :dt)",
          {
            replacements: {
              branch: req.branch,
              session,
              project: payload.poproject_name || null,
              cc: payload.pocostcenter,
              raise_by: payload.po_raise_by || null,
              payload: JSON.stringify(payload),
              token,
              by: req.logedINUser,
              dt: now,
            },
            type: invtDB.QueryTypes.INSERT,
            transaction: t,
          }
        );
        quotationId = `QT/${session}/${String(insertId).padStart(5, "0")}`;
        await invtDB.query("UPDATE po_quotation SET quotation_id = :qid WHERE ID = :id", {
          replacements: { qid: quotationId, id: insertId },
          type: invtDB.QueryTypes.UPDATE,
          transaction: t,
        });

        for (let v = 0; v < vendors.length; v++) {
          const ven = vendors[v];
          const file = files.find((f) => f.fieldname === `file_${v}`);
          const rates = ven.rates.map((r) => toNumber(r));
          await invtDB.query(
            "INSERT INTO po_quotation_vendor (quotation_ref, sort_order, vendor_code, vendor_name, vendor_branch, vendor_address, gsttype, rates, total_value, remark, attachment_file, attachment_name) VALUES (:ref, :sort, :code, :name, :branch, :address, :gsttype, :rates, :total, :remark, :file, :fname)",
            {
              replacements: {
                ref: insertId,
                sort: v,
                code: ven.vendor_code,
                name: ven.vendor_name || null,
                branch: ven.vendor_branch,
                address: ven.vendor_address || "",
                gsttype: ven.gsttype === "I" ? "I" : "L",
                rates: JSON.stringify(rates),
                total: rowValue(payload, rates).toFixed(2),
                remark: ven.remark || null,
                file: file.filename,
                fname: file.originalname,
              },
              type: invtDB.QueryTypes.INSERT,
              transaction: t,
            }
          );
        }
        await t.commit();
      } catch (err) {
        await t.rollback();
        throw err;
      }

      const data = await loadQuotation("quotation_id = :q", { q: quotationId });
      const mail = await sendApproverMail(data, approvers);
      if (mail?.code !== 200) {
        return res.json({
          success: true,
          status: "success",
          message: `Quotation ${quotationId} saved, but the approval mail could not be sent. Please contact administrator.`,
          data: { quotation_id: quotationId },
        });
      }

      return res.json({
        success: true,
        status: "success",
        message: `Quotation ${quotationId} sent to the approver by mail`,
        data: { quotation_id: quotationId },
      });
    } catch (err) {
      removeUploaded(files);
      return helper.errorResponse(res, err);
    }
  }
);
const loadQuotation = async (where, replacements) => {
  const rows = await invtDB.query(`SELECT * FROM po_quotation WHERE ${where} LIMIT 1`, {
    replacements,
    type: invtDB.QueryTypes.SELECT,
  });
  if (!rows.length) return null;
  const vendors = await invtDB.query(
    "SELECT * FROM po_quotation_vendor WHERE quotation_ref = :ref ORDER BY sort_order",
    { replacements: { ref: rows[0].ID }, type: invtDB.QueryTypes.SELECT }
  );
  return {
    quotation: rows[0],
    payload: parseJSON(rows[0].payload, {}),
    vendors: vendors.map((v) => ({ ...v, rates: parseJSON(v.rates, []) })),
  };
};

const esc = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const money = (n) =>
  toNumber(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Base URL of this API for the links in the approver mail.
// Set QUOTATION_ACTION_URL in .env to the public API URL on the server.
const actionBaseUrl = () =>
  (
    process.env.QUOTATION_ACTION_URL ||
    (process.env.STAGE === "PROD" ? process.env.API_URL : `http://localhost:${process.env.PORT || 3003}`)
  ).replace(/\/+$/, "");

const actionLink = (q, act, vendorId) =>
  `${actionBaseUrl()}/purchaseOrder/quotation/action?q=${encodeURIComponent(q.quotation_id)}&t=${q.action_token}&act=${act}${
    vendorId ? `&v=${vendorId}` : ""
  }`;

const lookupNames = async (data) => {
  const { quotation, payload } = data;
  const keys = (payload.component || []).filter(Boolean);
  const comps = keys.length
    ? await invtDB.query(
        "SELECT c.component_key, c.c_part_no, c.c_name, u.units_name FROM components c LEFT JOIN units u ON u.units_id = c.c_uom WHERE c.component_key IN (:keys)",
        { replacements: { keys }, type: invtDB.QueryTypes.SELECT }
      )
    : [];
  const compMap = Object.fromEntries(comps.map((c) => [c.component_key, c]));
  const users = await invtDB.query(
    "SELECT CustID, user_name FROM admin_login WHERE CustID IN (:ids)",
    {
      replacements: { ids: [quotation.insert_by, quotation.raise_by || quotation.insert_by] },
      type: invtDB.QueryTypes.SELECT,
    }
  );
  const userMap = Object.fromEntries(users.map((u) => [u.CustID, u.user_name]));
  const cc = await invtDB.query(
    "SELECT cost_center_name FROM cost_center WHERE cost_center_key = :cc LIMIT 1",
    { replacements: { cc: quotation.cost_center }, type: invtDB.QueryTypes.SELECT }
  );
  return {
    items: (payload.component || []).map((key, i) => ({
      part_no: compMap[key]?.c_part_no || "",
      name: compMap[key]?.c_name || key,
      uom: compMap[key]?.units_name || "",
      qty: toNumber(payload.qty?.[i]),
      gstrate: payload.gstrate?.[i] ?? "",
    })),
    createdBy: userMap[quotation.insert_by] || quotation.insert_by,
    raisedBy: userMap[quotation.raise_by] || quotation.raise_by || "--",
    costCenter: cc[0]?.cost_center_name || quotation.cost_center,
  };
};

const sendApproverMail = async (data, approvers) => {
  const { quotation, payload, vendors } = data;
  const { items, createdBy, raisedBy, costCenter } = await lookupNames(data);
  const totals = vendors.map((v) => toNumber(v.total_value));
  const lowestTotal = Math.min(...totals);

  const th = "padding:8px 10px;border:1px solid #d9d9d9;background:#f0f5f5;text-align:left;font-size:13px;";
  const td = "padding:8px 10px;border:1px solid #e8e8e8;font-size:13px;";
  const best = "background:#e6f7e9;color:#237804;font-weight:600;";

  const itemRows = items
    .map((it, i) => {
      const lineRates = vendors.map((v) => toNumber(v.rates[i]));
      const minRate = Math.min(...lineRates);
      return `<tr>
        <td style="${td}">${i + 1}</td>
        <td style="${td}"><b>${esc(it.part_no)}</b> ${esc(it.name)}</td>
        <td style="${td}text-align:right;">${esc(it.qty)} ${esc(it.uom)}</td>
        <td style="${td}text-align:right;">${esc(it.gstrate)}%</td>
        ${lineRates
          .map(
            (r) =>
              `<td style="${td}text-align:right;${vendors.length > 1 && r === minRate ? best : ""}">${money(r)}</td>`
          )
          .join("")}
      </tr>`;
    })
    .join("");

  const vendorCards = vendors
    .map(
      (v, i) => `<tr>
        <td style="${td}"><b>${i + 1}. ${esc(v.vendor_name || v.vendor_code)}</b><br>
          <span style="color:#8c8c8c;">${esc(v.vendor_code)} | ${v.gsttype === "L" ? "Local" : "Inter-state"}</span>
          ${v.remark ? `<br><span style="color:#595959;">Remark: ${esc(v.remark)}</span>` : ""}
          <br><span style="color:#595959;">Attachment: ${esc(v.attachment_name || "--")}</span></td>
        <td style="${td}text-align:right;white-space:nowrap;"><b>&#8377; ${money(v.total_value)}</b>
          ${vendors.length > 1 && toNumber(v.total_value) === lowestTotal ? `<br><span style="color:#237804;font-weight:600;">Lowest</span>` : ""}</td>
        <td style="${td}text-align:center;">
          <a href="${actionLink(quotation, "approve", v.ID)}" style="display:inline-block;padding:8px 16px;background:#04b0a8;color:#fff;text-decoration:none;border-radius:4px;font-weight:600;font-size:13px;">Approve this vendor</a>
        </td>
      </tr>`
    )
    .join("");

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#262626;max-width:900px;">
    <p>Hi,</p>
    <p>A <b>Without-BOM PR</b> is waiting for your approval. Please compare the vendor quotations below
    (each vendor's quotation is attached to this mail) and approve one vendor. The PR will then be created
    for that vendor and go through the normal PR approval.</p>

    <table style="border-collapse:collapse;margin:12px 0;">
      <tr><td style="${td}color:#8c8c8c;">Quotation</td><td style="${td}"><b>${esc(quotation.quotation_id)}</b></td>
          <td style="${td}color:#8c8c8c;">Date</td><td style="${td}">${moment(quotation.insert_dt).format("DD-MM-YYYY HH:mm")}</td></tr>
      <tr><td style="${td}color:#8c8c8c;">Project</td><td style="${td}">${esc(quotation.project_name || "--")}</td>
          <td style="${td}color:#8c8c8c;">Cost center</td><td style="${td}">${esc(costCenter)}</td></tr>
      <tr><td style="${td}color:#8c8c8c;">Raised by</td><td style="${td}">${esc(raisedBy)}</td>
          <td style="${td}color:#8c8c8c;">Created by</td><td style="${td}">${esc(createdBy)}</td></tr>
      ${payload.pocomment ? `<tr><td style="${td}color:#8c8c8c;">Comment</td><td style="${td}" colspan="3">${esc(payload.pocomment)}</td></tr>` : ""}
    </table>

    <h3 style="margin:18px 0 8px;font-size:15px;">Rate comparison (before tax)</h3>
    <table style="border-collapse:collapse;width:100%;">
      <tr>
        <th style="${th}">#</th><th style="${th}">Component</th><th style="${th}text-align:right;">Qty</th><th style="${th}text-align:right;">GST</th>
        ${vendors.map((v) => `<th style="${th}text-align:right;">${esc(v.vendor_name || v.vendor_code)}</th>`).join("")}
      </tr>
      ${itemRows}
      <tr>
        <td style="${td}" colspan="4"><b>Total (before tax)</b></td>
        ${totals
          .map(
            (t) =>
              `<td style="${td}text-align:right;${vendors.length > 1 && t === lowestTotal ? best : "font-weight:600;"}">${money(t)}</td>`
          )
          .join("")}
      </tr>
    </table>
    <p style="font-size:12px;color:#8c8c8c;margin:4px 0 0;">Green = lowest rate.</p>

    <h3 style="margin:18px 0 8px;font-size:15px;">Vendors</h3>
    <table style="border-collapse:collapse;width:100%;">${vendorCards}</table>

    <p style="margin:18px 0;">
      Not approving any vendor?
      <a href="${actionLink(quotation, "reject")}" style="display:inline-block;padding:8px 16px;background:#fff;color:#cf1322;border:1px solid #cf1322;text-decoration:none;border-radius:4px;font-weight:600;font-size:13px;">Reject quotation</a>
    </p>
    <p style="font-size:12px;color:#8c8c8c;">Each button opens a confirmation page; nothing changes until you confirm there.</p>
  </div>`;

  const attachments = vendors
    .filter((v) => v.attachment_file)
    .map((v, i) => ({
      filename: `${i + 1}. ${v.vendor_name || v.vendor_code} - ${v.attachment_name || v.attachment_file}`.replace(/[\\/:*?"<>|]/g, " "),
      path: path.join(UPLOAD_DIR, path.basename(v.attachment_file)),
    }))
    .filter((a) => fs.existsSync(a.path));

  const result = await helper.sendMail(
    approvers.join(","),
    null,
    `Approval required: PR quotation ${quotation.quotation_id} (${vendors.length} vendor${vendors.length > 1 ? "s" : ""})`,
    html,
    attachments
  );
  if (result?.code !== 200) console.error("PR quotation mail failed:", result?.error?.message || result);
  return result;
};

// Runs createPO's handler in-process and returns its JSON response
const runCreatePO = (fakeReq) =>
  new Promise((resolve) => {
    let done = false;
    const finish = (body) => {
      if (!done) {
        done = true;
        resolve(body);
      }
    };
    const fakeRes = {
      statusCode: 200,
      req: fakeReq,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json: (body) => finish(body),
      send: (body) => finish(body),
    };
    Promise.resolve(poRouter.createPOHandler(fakeReq, fakeRes)).catch((e) =>
      finish({ success: false, message: e.message })
    );
  });

// Status mail to the user who created the quotation
const mailCreator = async (quotation, { subject, title, color, intro, details, closing }) => {
  const rows = await invtDB.query(
    "SELECT Email_ID, user_name FROM admin_login WHERE CustID = :id LIMIT 1",
    { replacements: { id: quotation.insert_by }, type: invtDB.QueryTypes.SELECT }
  );
  const to = String(rows[0]?.Email_ID || "").trim();
  if (!to) return;
  const td = "padding:8px 12px;border:1px solid #e8e8e8;font-size:13px;";
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#262626;max-width:640px;">
    <div style="background:${color};color:#fff;padding:14px 18px;border-radius:6px 6px 0 0;font-size:16px;font-weight:600;">${esc(title)}</div>
    <div style="border:1px solid #e8e8e8;border-top:0;padding:18px;border-radius:0 0 6px 6px;">
      <p style="margin:0 0 12px;">Dear ${esc(rows[0]?.user_name || "User")},</p>
      <p style="margin:0 0 14px;line-height:1.5;">${intro}</p>
      <table style="border-collapse:collapse;width:100%;margin-bottom:14px;">
        ${details
          .filter(([, v]) => v !== undefined && v !== null && v !== "")
          .map(([k, v]) => `<tr><td style="${td}color:#8c8c8c;width:38%;">${esc(k)}</td><td style="${td}font-weight:600;">${esc(v)}</td></tr>`)
          .join("")}
      </table>
      <p style="margin:0 0 14px;line-height:1.5;">${closing}</p>
      <p style="margin:0;">Regards,<br>IMS Procurement</p>
      <p style="margin:16px 0 0;font-size:11px;color:#8c8c8c;">This is a system generated mail. Please do not reply.</p>
    </div>
  </div>`;
  helper.sendMail(to, null, subject, html, null);
};

// STEP 1 APPROVE: create the normal PR for the chosen vendor
const approveQuotation = async (data, vendorId, remark, approver) => {
  const { quotation, payload, vendors } = data;
  const vendor = vendors.find((v) => String(v.ID) === String(vendorId));
  if (!vendor) return { ok: false, message: "This vendor does not belong to the quotation." };

  const [, lock] = await invtDB.query(
    "UPDATE po_quotation SET status = 'PROCESSING' WHERE ID = :id AND status = 'PENDING' AND action_token = :t",
    { replacements: { id: quotation.ID, t: quotation.action_token } }
  );
  if (!lock || !lock.affectedRows) return { ok: false, message: "This quotation is no longer pending." };

  const extraComment = `Without-BOM quotation ${quotation.quotation_id}`;
  const body = {
    ...payload,
    vendorname: vendor.vendor_code,
    vendorbranch: vendor.vendor_branch,
    vendoraddress: vendor.vendor_address || "",
    rate: vendor.rates,
    gsttype: (payload.component || []).map(() => vendor.gsttype),
    // Quantity deviations are flagged on the PR and handled in normal (step 2) approval
    confirmQtyExceed: true,
    pocomment: payload.pocomment ? `${payload.pocomment} | ${extraComment}` : extraComment,
  };

  let result;
  try {
    result = await runCreatePO({
      body,
      branch: quotation.company_branch,
      logedINUser: quotation.insert_by,
      session: quotation.txn_session,
      headers: {},
    });
  } catch (e) {
    result = { success: false, message: e.message };
  }

  if (!result || !result.success) {
    await invtDB.query("UPDATE po_quotation SET status = 'PENDING' WHERE ID = :id", {
      replacements: { id: quotation.ID },
    });
    const msg =
      typeof result?.message === "string" ? result.message : result?.message?.msg || "unknown error";
    return { ok: false, message: `PR could not be created: ${msg}` };
  }

  const poId = result.data?.po_id || null;
  await invtDB.query(
    "UPDATE po_quotation SET status = 'APPROVED', selected_vendor_id = :vid, po_id = :po, approver_remark = :remark, approved_by = :by, approved_dt = :dt, action_token = NULL WHERE ID = :id",
    {
      replacements: {
        vid: vendor.ID,
        po: poId,
        remark: remark || null,
        by: approver,
        dt: moment().format("YYYY-MM-DD HH:mm:ss"),
        id: quotation.ID,
      },
    }
  );

  mailCreator(quotation, {
    subject: `Quotation approved: ${quotation.quotation_id} | PR ${poId} created`,
    title: "Quotation Final Approval Received",
    color: "#04b0a8",
    intro: `We are pleased to inform you that your quotation <b>${esc(quotation.quotation_id)}</b> has received final approval. The vendor below has been selected and a Purchase Request has been created at the approved rates.`,
    details: [
      ["Quotation", quotation.quotation_id],
      ["PR number", poId],
      ["Approved vendor", `${vendor.vendor_name || ""} (${vendor.vendor_code})`],
      ["Approved value (before tax)", `Rs. ${money(vendor.total_value)}`],
      ["Project", quotation.project_name],
      ["Approved on", moment().format("DD-MM-YYYY hh:mm A")],
      ["Approver remark", remark || "--"],
    ],
    closing: `Please proceed with the further action. PR <b>${esc(poId)}</b> is now available under <b>Procurement &gt; Requested PR</b> for the regular PR approval.`,
  });

  return {
    ok: true,
    message: `Approved. PR ${poId} has been created for ${vendor.vendor_name || vendor.vendor_code} and is now waiting for normal PR approval.`,
  };
};

const rejectQuotation = async (data, remark, approver) => {
  const { quotation } = data;
  const [, upd] = await invtDB.query(
    "UPDATE po_quotation SET status = 'REJECTED', approver_remark = :remark, approved_by = :by, approved_dt = :dt, action_token = NULL WHERE ID = :id AND status = 'PENDING' AND action_token = :t",
    {
      replacements: {
        remark,
        by: approver,
        dt: moment().format("YYYY-MM-DD HH:mm:ss"),
        id: quotation.ID,
        t: quotation.action_token,
      },
    }
  );
  if (!upd || !upd.affectedRows) return { ok: false, message: "This quotation is no longer pending." };
  mailCreator(quotation, {
    subject: `Quotation rejected: ${quotation.quotation_id}`,
    title: "Quotation Not Approved",
    color: "#cf1322",
    intro: `Your quotation <b>${esc(quotation.quotation_id)}</b> has not been approved by the approver.`,
    details: [
      ["Quotation", quotation.quotation_id],
      ["Project", quotation.project_name],
      ["Rejected on", moment().format("DD-MM-YYYY hh:mm A")],
      ["Reason", remark],
    ],
    closing: "Please review the reason above and raise a fresh request with revised quotations if required.",
  });
  return { ok: true, message: `Quotation ${quotation.quotation_id} has been rejected.` };
};

// --- Pages opened from the approver mail (no login; the token in the link is the key) ---

const page = (res, title, inner, code = 200) =>
  res.status(code).type("html").send(`<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:Arial,Helvetica,sans-serif;background:#f5f7f7;color:#262626;margin:0;padding:40px 16px}
.box{max-width:560px;margin:0 auto;background:#fff;border:1px solid #e8e8e8;border-radius:8px;padding:24px}
h2{margin:0 0 12px;font-size:20px}textarea{width:100%;box-sizing:border-box;min-height:80px;padding:8px;border:1px solid #d9d9d9;border-radius:4px;font:inherit}
button{padding:10px 20px;border:0;border-radius:4px;font-weight:600;font-size:14px;cursor:pointer;color:#fff}
.ok{background:#04b0a8}.danger{background:#cf1322}.muted{color:#8c8c8c;font-size:13px}</style></head>
<body><div class="box"><h2>${esc(title)}</h2>${inner}</div></body></html>`);

const loadByToken = async (q, t) => {
  if (!q || !t || !/^[a-f0-9]{48}$/.test(String(t))) return null;
  return loadQuotation("quotation_id = :q AND action_token = :t", { q: String(q), t: String(t) });
};

router.get("/quotation/action", async (req, res) => {
  try {
    const { q, t, act, v } = req.query;
    const data = await loadByToken(q, t);
    if (!data) return page(res, "Link not valid", `<p>This link is not valid or the quotation was already approved or rejected.</p>`, 404);
    if (data.quotation.status !== "PENDING")
      return page(res, "Already processed", `<p>Quotation ${esc(q)} is ${esc(data.quotation.status.toLowerCase())}.</p>`);

    const hidden = `<input type="hidden" name="q" value="${esc(q)}"><input type="hidden" name="t" value="${esc(t)}">`;
    if (act === "approve") {
      const vendor = data.vendors.find((x) => String(x.ID) === String(v));
      if (!vendor) return page(res, "Vendor not found", `<p>This vendor does not belong to quotation ${esc(q)}.</p>`, 404);
      return page(
        res,
        `Approve ${vendor.vendor_name || vendor.vendor_code}?`,
        `<p>Quotation <b>${esc(q)}</b><br>Project: ${esc(data.quotation.project_name || "--")}<br>
        Total (before tax): <b>&#8377; ${money(vendor.total_value)}</b></p>
        <p class="muted">A PR will be created for this vendor at the quoted rates and sent for normal PR approval.</p>
        <form method="POST" action="action">${hidden}<input type="hidden" name="act" value="approve"><input type="hidden" name="v" value="${esc(vendor.ID)}">
        <p><textarea name="remark" placeholder="Remark (optional)"></textarea></p>
        <button class="ok" type="submit">Confirm approval</button></form>`
      );
    }
    if (act === "reject") {
      return page(
        res,
        `Reject quotation ${q}?`,
        `<p>Project: ${esc(data.quotation.project_name || "--")}</p>
        <form method="POST" action="action">${hidden}<input type="hidden" name="act" value="reject">
        <p><textarea name="remark" placeholder="Reason for rejection (required)" required></textarea></p>
        <button class="danger" type="submit">Confirm rejection</button></form>`
      );
    }
    return page(res, "Link not valid", `<p>Unknown action.</p>`, 400);
  } catch (err) {
    console.error(err);
    return page(res, "Something went wrong", `<p>Please try again later.</p>`, 500);
  }
});

router.post("/quotation/action", async (req, res) => {
  try {
    const { q, t, act, v } = req.body || {};
    const remark = String(req.body?.remark || "").trim();
    const data = await loadByToken(q, t);
    if (!data) return page(res, "Link not valid", `<p>This link is not valid or the quotation was already approved or rejected.</p>`, 404);

    const approver = getApproverEmails().join(",").slice(0, 128) || "mail-approver";
    let result;
    if (act === "approve") result = await approveQuotation(data, v, remark, approver);
    else if (act === "reject") {
      if (!remark) return page(res, "Remark required", `<p>Please go back and enter the reason for rejection.</p>`, 400);
      result = await rejectQuotation(data, remark, approver);
    } else return page(res, "Link not valid", `<p>Unknown action.</p>`, 400);

    return page(res, result.ok ? "Done" : "Could not complete", `<p>${esc(result.message)}</p>`, result.ok ? 200 : 409);
  } catch (err) {
    console.error(err);
    return page(res, "Something went wrong", `<p>Please try again later.</p>`, 500);
  }
});

module.exports = router;
