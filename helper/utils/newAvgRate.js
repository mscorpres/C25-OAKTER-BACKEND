const moment = require("moment");
const { invtDB, invtOakterDB } = require("../../config/db/connection");

// invtDB       -> C25 (Oakter)
// invtOakterDB -> Alwar (B36)

const INR_CURRENCY = 364907247; // INR

const CUTOFF_DATE = "2026-07-13 21:45:00"; // cutoff 13 July 2026 09:45 PM
exports.CUTOFF_DATE = CUTOFF_DATE;

const PRE_CUTOFF_START = "2025-04-01 00:00:00";

function formatDateForSQL(dt) {
  if (!dt) return null;
  if (typeof dt === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dt.trim())) {
    return `${dt.trim()} 23:59:59`;
  }
  const m = moment(dt, [
    moment.ISO_8601,
    "YYYY-MM-DD HH:mm:ss",
    "YYYY-MM-DD",
    "DD-MM-YYYY HH:mm:ss",
    "DD-MM-YYYY",
  ]);
  return m.isValid() ? m.format("YYYY-MM-DD HH:mm:ss") : null;
}

/**
 * Resolve component_key in Alwar DB (invtOakterDB):
 * 1. Direct component_key match.
 * 2. Fallback match by c_part_no if C25 and Alwar have different keys.
 */
async function resolveAlwarComponentKey(componentKey) {
  const directMatch = await invtOakterDB.query(
    `SELECT component_key
       FROM components
      WHERE component_key = :componentKey
      LIMIT 1`,
    {
      replacements: { componentKey },
      type: invtOakterDB.QueryTypes.SELECT,
    },
  );
  if (directMatch.length > 0) {
    return directMatch[0].component_key;
  }

  const c25Comp = await invtDB.query(
    `SELECT c_part_no
       FROM components
      WHERE component_key = :componentKey
      LIMIT 1`,
    {
      replacements: { componentKey },
      type: invtDB.QueryTypes.SELECT,
    },
  );
  if (!c25Comp.length || !c25Comp[0].c_part_no) {
    return componentKey;
  }

  const alwarComp = await invtOakterDB.query(
    `SELECT component_key
       FROM components
      WHERE c_part_no = :partNo
      LIMIT 1`,
    {
      replacements: { partNo: c25Comp[0].c_part_no },
      type: invtOakterDB.QueryTypes.SELECT,
    },
  );
  return alwarComp.length > 0 ? alwarComp[0].component_key : componentKey;
}

/**
 * Rate calculate karo:
 * - final_rate > 0       → final_rate use karo
 * - currency != INR      → (qty * in_po_rate * exchange_rate + custom_duty + freight_charge) / qty
 * - currency == INR      → in_po_rate use karo
 */
function calculateRate(txn) {
  const finalRate = parseFloat(txn.final_rate) || 0;
  const inPoRate = parseFloat(txn.in_po_rate) || 0;
  const exchangeRate = parseFloat(txn.exchange_rate) || 1;
  const customDuty = parseFloat(txn.custom_duty) || 0;
  const freightCharge = parseFloat(txn.freight_charge) || 0;
  const qty = parseFloat(txn.qty) || 0;
  const currencyType = parseInt(txn.currency_type) || INR_CURRENCY;

  // ✅ final_rate > 0 → use karo directly
  if (finalRate > 0) {
    return finalRate;
  }

  // ✅ Foreign currency → import formula
  if (currencyType !== INR_CURRENCY) {
    // (qty * in_po_rate * exchange_rate + custom_duty + freight_charge) / qty
    if (qty > 0) {
      return (qty * inPoRate * exchangeRate + customDuty + freightCharge) / qty;
    }
    return 0;
  }

  // ✅ INR → seedha in_po_rate
  return inPoRate;
}

/**
 * WVR direction rules — SINGLE SOURCE OF TRUTH.
 *
 * isInwardTxn  : stock me value + qty add karta hai
 * isOutwardTxn : stock se qty ghatata hai (current WVR par issue hota hai)
 *
 * NOTE:
 *  - CONSUMPTION HAMESHA OUT (loc_storable chahe kuch bhi ho).
 *  - TRANSFER kabhi in/out nahi — internal movement hai, company-wide
 *    stock/WVR par net-zero (NO-CHANGE).
 *  - JOB WORK: sirf JW Outward (OUT) aur RM Return (IN) ka impact.
 *    JW Inward (IN-JWI) aur SFG-CONSUMPTION (vendor ke paas jobwork stock
 *    se consumption — RM JW Outward par pehle hi ghat chuka) NO-CHANGE.
 */
function isInwardTxn(txn) {
  return (
    (txn.trans_type === "INWARD" &&
      txn.in_module !== "IN-WO" &&
      txn.vendor_type === "v01") ||
    (txn.trans_type === "INWARD" &&
      txn.in_module === "IN-JWI" &&
      txn.vendor_type === "j01") ||
    (txn.trans_type === "INWARD" && txn.in_module === "PART-CONV") ||
    (txn.trans_type === "INWARD" && txn.in_module === "IN-QCA")  ||
    (txn.trans_type === "INWARD" && txn.vendor_type === "BT") ||
    (txn.trans_type === "TRANSFER" &&
      txn.trans_mode === "return" &&
      txn.vendor_type === "j01")
  );
}

function isOutwardTxn(txn) {
  const locStorable = parseInt(txn.loc_storable);
  return (
    (locStorable === 0 && txn.trans_type === "ISSUE") ||
    txn.trans_type === "CONSUMPTION" ||
    (txn.trans_type === "JOBWORK" && txn.vendor_type === "j01") ||
    txn.trans_type === "SFG-CONSUMPTION"
  );
}

function isRFPComponent(newPartNo) {
  return (
    typeof newPartNo === "string" && newPartNo.toUpperCase().includes("RFP")
  );
}
exports.isRFPComponent = isRFPComponent;

/**
 * WAR engine.
 * Supports optional opening { qty, value, rate } for Alwar preCutoffWAR.
 */
function runWAR(transactions, opening = null) {
  let runningQty = opening ? parseFloat(opening.qty) || 0 : 0;
  let runningValue = opening ? parseFloat(opening.value) || 0 : 0;
  let lastWVR = opening ? parseFloat(opening.rate) || 0 : 0;

  for (const txn of transactions) {
    const qty = parseFloat(txn.qty) || 0;

    if (isInwardTxn(txn)) {
      runningValue = runningValue + qty * calculateRate(txn);
      runningQty = runningQty + qty;
    } else if (isOutwardTxn(txn)) {
      const currentWVR = runningQty > 0 ? runningValue / runningQty : lastWVR;
      runningValue = Math.max(0, runningValue - qty * currentWVR);
      runningQty = Math.max(0, runningQty - qty);
    }

    if (runningQty > 0) {
      lastWVR = runningValue / runningQty;
    } else {
      runningValue = 0;
    }
  }

  return {
    rate: parseFloat(lastWVR.toFixed(10)),
    qty: runningQty,
  };
}

async function preCutoffWAR(componentKey, date, currentID) {
  const upTo = !date || date > CUTOFF_DATE ? CUTOFF_DATE : date;
  const idCondition =
    currentID == null
      ? "rm_location.insert_date <= :date"
      : `(rm_location.insert_date < :date
          OR (rm_location.insert_date = :date AND rm_location.ID <= :currentID))`;

  const [transactions, openRows] = await Promise.all([
    invtOakterDB.query(
      `SELECT rm_location.ID, rm_location.trans_type, rm_location.in_module,
              rm_location.vendor_type, rm_location.trans_mode,
              rm_location.currency_type, rm_location.exchange_rate,
              rm_location.custom_duty, rm_location.freight_charge,
              lm_in.loc_storable, rm_location.qty, rm_location.in_po_rate,
              rm_location.final_rate, rm_location.insert_date
         FROM rm_location
         LEFT JOIN location_main AS lm_in ON lm_in.location_key = rm_location.loc_in
        WHERE rm_location.components_id = :componentKey
          AND rm_location.insert_date >= :startDate
          AND rm_location.trans_type NOT IN ('CANCELLED', 'REJECTION', 'MIN_PENDING', 'REVERSE')
          AND ${idCondition}
        ORDER BY rm_location.insert_date ASC, rm_location.ID ASC`,
      {
        replacements: {
          componentKey,
          startDate: PRE_CUTOFF_START,
          date: upTo,
          currentID,
        },
        type: invtOakterDB.QueryTypes.SELECT,
      },
    ),
    invtOakterDB.query(
      `SELECT average_rate, closing_qty FROM tbl_average_rate
        WHERE component_key = :componentKey LIMIT 1`,
      {
        replacements: { componentKey },
        type: invtOakterDB.QueryTypes.SELECT,
      },
    ),
  ]);

  const openQty = openRows.length ? parseFloat(openRows[0].closing_qty) || 0 : 0;
  const openRate = openRows.length ? parseFloat(openRows[0].average_rate) || 0 : 0;

  const war = runWAR(transactions, {
    qty: openQty,
    value: openQty * openRate,
    rate: openRate,
  });

  return war.rate;
}

async function getOpeningBalance(componentKey) {
  const avgRows = await invtOakterDB.query(
    `SELECT last_rate, closing_stock, closing_stock_value
       FROM tbl_average_rate_2026
      WHERE component_key = :componentKey
      LIMIT 1`,
    {
      replacements: { componentKey },
      type: invtOakterDB.QueryTypes.SELECT,
    },
  );

  let qty = 0;
  let value = 0;
  let rate = 0;

  if (avgRows.length > 0) {
    qty = parseFloat(avgRows[0].closing_stock) || 0;
    value = parseFloat(avgRows[0].closing_stock_value) || 0;
    rate = parseFloat(avgRows[0].last_rate) || 0;
  }

  if (rate <= 0) {
    rate = await preCutoffWAR(componentKey, CUTOFF_DATE, null);
  }

  if (rate <= 0) {
    const lastInward = await invtOakterDB.query(
      `SELECT in_po_rate, final_rate, exchange_rate, currency_type,
              custom_duty, freight_charge, qty
         FROM rm_location
        WHERE components_id = :componentKey
          AND trans_type = 'INWARD'
          AND vendor_type IN ('v01', 'j01')
          AND in_module NOT IN ('IN-WO', 'IN-FGRETURN')
          AND insert_date <= :cutoffDate
          AND (in_po_rate > 0 OR final_rate > 0)
        ORDER BY insert_date DESC, ID DESC
        LIMIT 1`,
      {
        replacements: { componentKey, cutoffDate: CUTOFF_DATE },
        type: invtOakterDB.QueryTypes.SELECT,
      },
    );
    if (lastInward.length > 0) {
      rate = calculateRate(lastInward[0]);
    }
  }

  if (qty > 0 && value <= 0 && rate > 0) {
    value = qty * rate;
  }

  return { qty, value, rate };
}

/**
 * Alwar (B36) WAR — runs on invtOakterDB WITH cutoff & opening balance.
 */
async function calculateBranchAlwar(componentKey, date = null) {
  try {
    const alwarComponentKey = await resolveAlwarComponentKey(componentKey);
    const formattedDate = formatDateForSQL(date);
    const cutoffMoment = moment(CUTOFF_DATE, "YYYY-MM-DD HH:mm:ss");

    if (formattedDate && moment(formattedDate).isSameOrBefore(cutoffMoment)) {
      const preRate = await preCutoffWAR(alwarComponentKey, formattedDate, null);
      return parseFloat((preRate || 0).toFixed(10));
    }

    const dateCondition = formattedDate
      ? `AND rm_location.insert_date <= :date`
      : ``;

    const transactions = await invtOakterDB.query(
      `SELECT
          rm_location.ID,
          rm_location.trans_type,
          rm_location.in_module,
          rm_location.vendor_type,
          rm_location.trans_mode,
          rm_location.currency_type,
          rm_location.exchange_rate,
          rm_location.custom_duty,
          rm_location.freight_charge,
          lm_in.loc_storable,
          rm_location.qty,
          rm_location.in_po_rate,
          rm_location.final_rate,
          rm_location.insert_date
        FROM rm_location
        LEFT JOIN location_main AS lm_in
               ON lm_in.location_key = rm_location.loc_in
        WHERE rm_location.components_id = :componentKey
          AND rm_location.trans_type NOT IN ('CANCELLED', 'REJECTION', 'MIN_PENDING', 'REVERSE')
          ${dateCondition}
        ORDER BY rm_location.insert_date ASC, rm_location.ID ASC`,
      {
        replacements: {
          componentKey: alwarComponentKey,
          ...(formattedDate && { date: formattedDate }),
        },
        type: invtOakterDB.QueryTypes.SELECT,
      },
    );

    const hasPostCutoffTxn = transactions.some((txn) =>
      moment(txn.insert_date).isAfter(cutoffMoment),
    );

    const opening = await getOpeningBalance(alwarComponentKey);

    if (!hasPostCutoffTxn) {
      const openingRate = parseFloat(opening.rate) || 0;
      return parseFloat(openingRate.toFixed(10));
    }

    let runningQty = parseFloat(opening.qty) || 0;
    let runningValue = parseFloat(opening.value) || 0;
    let lastWVR = parseFloat(opening.rate) || 0;

    for (const txn of transactions) {
      if (moment(txn.insert_date).isSameOrBefore(cutoffMoment)) {
        continue;
      }

      const qty = parseFloat(txn.qty) || 0;
      const rate = parseFloat(calculateRate(txn)) || 0;

      if (isInwardTxn(txn)) {
        runningValue = runningValue + qty * rate;
        runningQty = runningQty + qty;
      } else if (isOutwardTxn(txn)) {
        const currentWVR = runningQty > 0 ? runningValue / runningQty : lastWVR;
        runningValue = Math.max(0, runningValue - qty * currentWVR);
        runningQty = Math.max(0, runningQty - qty);
      }

      if (runningQty > 0) {
        lastWVR = runningValue / runningQty;
      } else {
        runningValue = 0;
      }
    }

    const finalWVR = runningQty > 0 ? runningValue / runningQty : lastWVR;
    return parseFloat((finalWVR || 0).toFixed(10));
  } catch (error) {
    console.error("Error calculating Alwar WVR:", error);
    throw error;
  }
}
exports.calculateBranchAlwar = calculateBranchAlwar;

async function fetchTransactions(
  componentKey,
  extraCondition = "",
  extraReplacements = {},
  db = invtDB,
  transaction = null,
) {
  return db.query(
    `SELECT
        rm_location.ID,
        rm_location.trans_type,
        rm_location.in_module,
        rm_location.vendor_type,
        rm_location.trans_mode,
        rm_location.currency_type,
        rm_location.exchange_rate,
        rm_location.custom_duty,
        rm_location.freight_charge,
        lm_in.loc_storable,
        rm_location.qty,
        rm_location.in_po_rate,
        rm_location.final_rate,
        rm_location.insert_date
      FROM rm_location
      LEFT JOIN location_main AS lm_in ON lm_in.location_key = rm_location.loc_in
      WHERE rm_location.components_id = :componentKey
        AND rm_location.trans_type NOT IN ('CANCELLED', 'REJECTION', 'MIN_PENDING', 'REVERSE')
        ${extraCondition}
      ORDER BY rm_location.insert_date ASC, rm_location.ID ASC`,
    {
      replacements: { componentKey, ...extraReplacements },
      type: db.QueryTypes.SELECT,
      ...(transaction ? { transaction } : {}),
    },
  );
}

/**
 * C25 Component WAR (NO cutoff).
 * Checks Alwar (invtOakterDB, with cutoff) ONLY when C25 rate is 0.
 */
exports.newWeightedAverageRate = async function (
  componentKey,
  date = null,
  currentID = null,
  withStock = false,
  db = invtDB,
  transaction = null,
  allowAlwarFallback = true,
) {
  try {
    const formattedDate = formatDateForSQL(date);

    let condition = ``;
    if (formattedDate && currentID) {
      condition = `AND (
              rm_location.insert_date < :date
              OR (rm_location.insert_date = :date AND rm_location.ID <= :currentID)
            )`;
    } else if (formattedDate) {
      condition = `AND rm_location.insert_date <= :date`;
    }

    const transactions = await fetchTransactions(
      componentKey,
      condition,
      {
        ...(formattedDate && { date: formattedDate }),
        ...(currentID && { currentID }),
      },
      db,
      transaction,
    );

    const result = runWAR(transactions);

    if (result.rate === 0 && allowAlwarFallback) {
      const alwarRate = await calculateBranchAlwar(componentKey, formattedDate);
      if (alwarRate > 0) {
        result.rate = alwarRate;
      }
    }

    return withStock ? result : result.rate;
  } catch (error) {
    console.error("Error calculating WVR:", error);
    throw error;
  }
};

exports.calculateWARForTallyAPI = async function (
  componentKey,
  insertDate,
  rowId,
  db,
) {
  try {
    const result = await db.query(
      `SELECT in_po_rate, exchange_rate, custom_duty, freight_charge, qty, final_rate, currency_type
       FROM rm_location WHERE ID = :rowId LIMIT 1`,
      { replacements: { rowId }, type: db.QueryTypes.SELECT },
    );
    if (!result.length) return 0;
    const rate = calculateRate(result[0]);
    return parseFloat(rate.toFixed(10));
  } catch (error) {
    console.error("Error in calculateWARForTallyAPI:", error);
    throw error;
  }
};

module.exports.calculateRate = calculateRate;

/**
 * FG ka rate calculate karo uske components ke WAR se.
 * Refurb (RFP) components FG rate me count nahi hote.
 * @param {string} mfgRefTransId2 - item.mfg_ref_transid_2
 * @param {number|string} inQty   - item.in_qty (FG quantity)
 * @returns {Promise<number>} - calculated FG rate per unit
 */
exports.calculateFGRate = async function (mfgRefTransId2, inQty) {
  if (!mfgRefTransId2) return 0;

  const compRows = await invtDB.query(
    `SELECT rm_location.ID AS row_id,
            rm_location.insert_date AS mfg_date,
            rm_location.qty,
            components.component_key,
            components.c_new_part_no
     FROM rm_location
     LEFT JOIN components ON rm_location.components_id = components.component_key
     WHERE rm_location.mfg_ppr_trans_id_2 = :mfg_no
       AND rm_location.trans_type = 'CONSUMPTION'`,
    {
      replacements: { mfg_no: mfgRefTransId2 },
      type: invtDB.QueryTypes.SELECT,
    },
  );

  if (!compRows.length) return 0;

  const fgQty = parseFloat(inQty) || 1;
  let totalValue = 0;

  for (const comp of compRows) {
    if (isRFPComponent(comp.c_new_part_no)) continue;
    const wvr = await exports.newWeightedAverageRate(
      comp.component_key,
      comp.mfg_date,
      comp.row_id,
    );
    totalValue += (parseFloat(comp.qty) || 0) * wvr;
  }

  return totalValue / fgQty;
};