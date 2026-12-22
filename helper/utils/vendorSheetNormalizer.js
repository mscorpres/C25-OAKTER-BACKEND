// /vendorSheetNormalizer.js
const moment = require("moment");

const cleanStr = (val) => {
  if (val === null || val === undefined) return null;
  const s = String(val).replace(/\s+/g, " ").trim();
  if (!s || ["--", "-", "N/A", "NA", "NULL", "UNDEFINED"].includes(s.toUpperCase())) {
    return null;
  }
  return s;
};

const cleanNumStr = (val) => {
  const s = cleanStr(val);
  return s ? s.replace(/\.0+$/, "") : null;
};

const cleanInt = (val) => {
  const s = cleanNumStr(val);
  if (!s) return null;
  const n = parseInt(s, 10);
  return Number.isNaN(n) ? null : n;
};

const cleanBool = (val) => {
  const s = cleanStr(val);
  return s && ["YES", "TRUE", "1", "Y"].includes(s.toUpperCase()) ? 1 : 0;
};

const cleanDate = (val) => {
  const s = cleanStr(val);
  if (!s) return null;
  const formats = [
    "YYYY-MM-DD",
    "DD-MM-YYYY",
    "DD/MM/YYYY",
    "MM/DD/YYYY",
    "YYYY-MM-DD HH:mm:ss",
    "DD/MM/YYYY HH:mm:ss",
    "MM/DD/YYYY HH:mm:ss",
    moment.ISO_8601,
  ];
  const m = moment(s, formats, true);
  if (m.isValid()) return m.format("YYYY-MM-DD");
  const loose = moment(s);
  return loose.isValid() ? loose.format("YYYY-MM-DD") : null;
};

const cleanDateTime = (val) => {
  const s = cleanStr(val);
  if (s) {
    const formats = [
      "YYYY-MM-DD HH:mm:ss",
      "DD/MM/YYYY HH:mm:ss",
      "MM/DD/YYYY HH:mm:ss",
      "DD-MM-YYYY HH:mm:ss",
      moment.ISO_8601,
    ];
    const m = moment(s, formats, true);
    if (m.isValid()) return m.format("YYYY-MM-DD HH:mm:ss");
  }
  return moment().tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss");
};

function normalizeGoogleSheetVendor(raw = {}) {
  return {
    registration_id: cleanStr(raw["Registration ID"]),
    source: "GOOGLE_SHEET",
    submitted_at: cleanDateTime(raw["Timestamp"]),

    // Exact header spelling from your sheet: "Email Address ( Recorded)" has a space after "("
    recorded_email: cleanStr(raw["Email Address ( Recorded)"]),
    gst_registered: cleanBool(raw["GST Registered"]),
    gst_no: cleanStr(raw["GST No"])?.toUpperCase() || null,
    company_name: cleanStr(raw["Company Name"]),
    business_type: cleanStr(raw["Business Type"]),
    commencement_date: cleanDate(raw["Date of Commencement of Business"]),
    cin_number: cleanStr(raw["CIN Number"])?.toUpperCase() || null,
    pan_number: cleanStr(raw["PAN Number"])?.toUpperCase() || null,
    payment_terms_days: cleanInt(raw["Payment Terms (days)"]) || 30,
    currency_of_ledger: cleanStr(raw["Currency of Ledger"]) || "INR",

    branch_name: cleanStr(raw["Branch Name"]),
    business_address: cleanStr(raw["Business Address"]),
    city: cleanStr(raw["City"]),
    state_ut: cleanStr(raw["State / Union Territory"]),
    pin_code: cleanNumStr(raw["PIN Code"]),

    reference_person: cleanStr(raw["Riot Labz Reference Person"]),
    contact_person_name: cleanStr(raw["Contact Person Name"]),
    designation: cleanStr(raw["Designation"]),
    contact_no: cleanNumStr(raw["Contact No"]),
    alt_contact_no: cleanNumStr(raw["Alternate Contact Number"]),
    fax_no: cleanNumStr(raw["Fax Number"]),
    email_id: cleanStr(raw["Email ID"])?.toLowerCase() || null,
    alt_email_id: cleanStr(raw["Alternate Email ID"])?.toLowerCase() || null,

    msme_registered: cleanBool(raw["MSME Registered"]),
    msme_year: cleanStr(raw["MSME Year"]),
    udyam_reg_no: cleanStr(raw["Udyam Registration Number"])?.toUpperCase() || null,
    enterprise_type: cleanStr(raw["Type of Enterprise"]),
    major_activity: cleanStr(raw["Major Activity"]),
    einvoice_applicable: cleanBool(raw["E-Invoice Applicable"]),
    einvoice_applicable_date: cleanDate(raw["Date of E-Invoice Applicability"]),

    bank_name: cleanStr(raw["Bank Name"]),
    bank_account_name: cleanStr(raw["Bank Account Name"]),
    account_type: cleanStr(raw["Account Type"]),
    bank_account_no: cleanNumStr(raw["Bank Account Number"]),
    ifsc_code: cleanStr(raw["IFSC Code"])?.toUpperCase() || null,
    bank_branch: cleanStr(raw["Bank Branch"]),
    bank_branch_address: cleanStr(raw["Bank Branch Address"]),
    payment_mode: cleanStr(raw["Payment Mode"]),

    pan_attachment_url: cleanStr(raw["PAN Attachment"]),
    gst_attachment_url: cleanStr(raw["GST Attachment"]),
    msme_attachment_url: cleanStr(raw["MSME Attachment"]),
    cancelled_cheque_url: cleanStr(raw["Cancelled Cheque Attachment"]),
    document_names: cleanStr(raw["Document Name(s)"]),
    authorised_signatory: cleanStr(raw["Authorised Signatory Name"]),
    declaration_accepted: cleanBool(raw["Declaration accepted"]),
    raw_payload: JSON.stringify(raw),
  };
}

module.exports = { normalizeGoogleSheetVendor };