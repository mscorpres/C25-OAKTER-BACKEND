const express = require("express");
const router = express.Router();

let { invtDB } = require("../../../config/db/connection");

const auth = require("../../../middleware/auth");
const permission = require("../../../middleware/permission");
const Validator = require("validatorjs");

// GET ALL PART CONVERSION LOCATIONS
router.post("/conversion_locations", [auth.isAuthorized], async (req, res) => {
  try {
    let stmt1 = await invtDB.query("SELECT locations FROM location_allotted WHERE loc_all_key = :location_key", {
      replacements: { location_key: "2023112175131523" },
      type: invtDB.QueryTypes.SELECT,
    });

    let loc_ids = stmt1[0].locations.split(",");
    let locations = [];
    locations = await invtDB.query("SELECT location_key as id , loc_name as text FROM `location_main` WHERE `location_key` IN (:location_defined)", {
      replacements: { location_defined: loc_ids },
      type: invtDB.QueryTypes.SELECT,
    });
    return res.json({ status: "success", success: true, message: "", data: locations });
  } catch (error) {
      return helper.errorResponse(res, error);
  }
});

// INSERT CONVERSION OF PART
router.post("/saveConversion", [auth.isAuthorized], async (req, res) => {
  const validation = new Validator(
    {
      initial: req.body.initial,
      final: req.body.final,
    },
    {
      "initial.component_in": "required",
      "initial.qty_in": "required",
      "initial.loc_in": "required",
      "final.component_out": "required",
      "final.qty_out": "required",
      "final.loc_out": "required",
    }
  );

  if (validation.fails()) {
    return res.json({ status: "error", success: false, message: "something you missing in form field to supply" });
  }

   const rawType = req.body.type;
  const typeNorm =
    rawType == null || String(rawType).trim() === ""
      ? "rm"
      : String(rawType).trim().toLowerCase();
  if (typeNorm !== "rm" && typeNorm !== "sf") {
    return res.json({
      status: "error",
      success: false,
      message: "type must be 'rm' or 'sf'",
    });
  }
  const partInwardType = typeNorm === "sf" ? "SF_PART" : "RM_PART";

  let component_length = req.body.initial.component_in.length;

  const transaction = await invtDB.transaction();

  try {
    let transactionCode = await helper.genTransaction("CONVERSION", transaction);
    const { newWeightedAverageRate } = require("../../../helper/utils/newAvgRate");
    // Naye part ka rate = Σ(consumed qty × us part ka WAR) / final qty
    // (pehle rate save nahi hota tha → naya part ₹0 pe inward hota tha aur uska WAR gir jata tha)
    let consumedValue = 0;

    //OUT Components
    for (let i = 0; i < component_length; i++) {
      // OUTWARD
      let stmt1 = await invtDB.query("SELECT COALESCE(SUM(qty+other_qty), 0) AS total_outward FROM rm_location WHERE components_id = :component AND trans_type IN ('CONSUMPTION' , 'ISSUE' , 'JOBWORK' , 'REJECTION' , 'TRANSFER') AND loc_out = :location", {
        replacements: { component: req.body.initial.component_in[i], location: req.body.initial.loc_in[i] },
        type: invtDB.QueryTypes.SELECT,
      });

      let totalOut;
      if (stmt1.length > 0) {
        totalOut = stmt1[0].total_outward;
      } else {
        totalOut = 0;
      }

      //INWARD
      let stmt2 = await invtDB.query("SELECT COALESCE(SUM(qty+other_qty), 0) AS total_inward FROM rm_location WHERE components_id = :component AND trans_type IN ('INWARD' , 'ISSUE' , 'JOBWORK' , 'REJECTION' , 'TRANSFER') AND loc_in = :location", {
        replacements: { component: req.body.initial.component_in[i], location: req.body.initial.loc_in[i] },
        type: invtDB.QueryTypes.SELECT,
      });

      let totalIn;
      if (stmt2.length > 0) {
        totalIn = stmt2[0].total_inward;
      } else {
        totalIn = 0;
      }

      if (parseInt(totalIn) - parseInt(totalOut) >= parseInt(req.body.initial.qty_in[i])) {
        const consumedRate = (await newWeightedAverageRate(req.body.initial.component_in[i])) || 0;
        consumedValue += (Number(req.body.initial.qty_in[i]) || 0) * consumedRate;

        let stmt4 = await invtDB.query(
          "INSERT INTO rm_location (company_branch,loc_out,in_module,trans_type,inward_type,components_id,qty,insert_by,insert_date,any_remark,out_transaction_id,in_po_rate) VALUES (:branch,:loc_out,'PART-CONV','CONSUMPTION',:inward_type,:component,:qty,:insert_by,:insert_date,:remark,:out_transaction,:rate)",
          {
            replacements: {
              rate: consumedRate,
              branch: req.branch,
              loc_out: req.body.initial.loc_in[i],
              inward_type: partInwardType,
              component: req.body.initial.component_in[i],
              qty: req.body.initial.qty_in[i],
              insert_by: req.logedINUser,
              insert_date: moment(new Date()).tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss"),
              remark: req.body.remarks == null ? "--" : req.body.remarks,
              out_transaction: transactionCode,
            },
            type: invtDB.QueryTypes.INSERT,
            transaction: transaction,
          }
        );

        if (stmt4.length === 0) {
          await transaction.rollback();
          return res.json({ status: "error", success: false, message: "Internal Error contact to system administrator" });
        }
      } else {
        await transaction.rollback();
        return res.json({ status: "error", success: false, message: "Out quantity not available in the location" });
      }
    }

    //IN Component
    const finalQty = Number(req.body.final.qty_out) || 0;
    const finalRate = finalQty > 0 ? consumedValue / finalQty : 0;
    let stmt3 = await invtDB.query(
      "INSERT INTO rm_location (company_branch,loc_in,in_module,trans_type,inward_type, components_id,qty,insert_by,insert_date,any_remark,in_transaction_id,in_po_rate) VALUES (:branch,:loc_in,'PART-CONV','INWARD', :inward_type,:component,:qty,:insert_by,:insert_date,:remark,:in_transaction,:rate)",
      {
        replacements: {
          rate: finalRate,
          branch: req.branch,
          loc_in: req.body.final.loc_out,
          inward_type: partInwardType,
          component: req.body.final.component_out,
          qty: req.body.final.qty_out,
          insert_by: req.logedINUser,
          insert_date: moment(new Date()).tz("Asia/Kolkata").format("YYYY-MM-DD HH:mm:ss"),
          remark: req.body.remarks == null ? "--" : req.body.remarks,
          in_transaction: transactionCode,
        },
        type: invtDB.QueryTypes.INSERT,
        transaction: transaction,
      }
    );

    if (stmt3.length === 0) {
      await transaction.rollback();
      return res.json({ status: "error", success: false, message: "Internal Error contact to system administrator" });
    }

    await transaction.commit();
    return res.json({ status: "success", success: true, message: "Conversion Completed", data: {} });
  } catch (error) {
      await transaction.rollback().catch(() => {});
      return helper.errorResponse(res, error);
  }
});

// GET REPORT OF PART CODE CONVERSION
router.get("/fetch/conversion", [auth.isAuthorized], async (req, res) => {
  const searchBy = req.query.wise;
  const searchValue = req.query.data;
  // const type = req.query.type;

  const validation = new Validator(req.query, {
    wise: "required",
    data: "required",
    // type: "required|in:sf,rm",
  });

  if (validation.fails()) {
    res.json({
      success: false,
      message: "something you missing in form field to supply",
      data: validation.errors.all(),
      status: "error",
    });
    return;
  }
  try {
    let stmt1;
    if (searchBy == "date") {
      const date = searchValue.match(/([0-9]{2})-([0-9]{2})-([0-9]{4})/g);
      const fromdate = moment(date[0], "DD-MM-YYYY").format("YYYY-MM-DD");
      const todate = moment(date[1], "DD-MM-YYYY").format("YYYY-MM-DD");
      const durationInMonths = moment(date[1], "DD-MM-YYYY").diff(
        moment(date[0], "DD-MM-YYYY"),
        "months",
      );

      if (durationInMonths > 3) {
        return res.json({
          success: false,
          message:
            "on the w.e.f Nov 11, 2021: We can provide you 90 days OR (3 months) data only",
          status: "error",
        });
      }

      stmt1 = await invtDB.query(
        "SELECT rm_location.ID, rm_location.components_id, admin_login.user_name, location_main.loc_name, rm_location.in_transaction_id, rm_location.qty, components.c_part_no, components.c_new_part_no, components.c_name, units.units_name, rm_location.insert_date FROM rm_location LEFT JOIN components ON components.component_key = rm_location.components_id LEFT JOIN units On units.units_id = components.c_uom LEFT JOIN admin_login ON admin_login.CustID = rm_location.insert_by LEFT JOIN location_main ON location_main.location_key = rm_location.loc_in WHERE rm_location.company_branch = :branch AND rm_location.in_module = 'PART-CONV' AND rm_location.trans_type = 'INWARD' AND DATE_FORMAT(rm_location.insert_date,'%Y-%m-%d') BETWEEN :from AND :to ORDER BY rm_location.ID DESC",
        {
          replacements: { branch: req.branch, from: fromdate, to: todate },
          type: invtDB.QueryTypes.SELECT,
        },
      );
    } 
    // else if (searchBy == "rm") {
    //   stmt1 = await invtDB.query(
    //     "SELECT admin_login.user_name, location_main.loc_name, rm_location.in_transaction_id, rm_location.components_id, rm_location.qty, components.c_part_no, components.c_new_part_no, components.c_name, units.units_name, rm_location.insert_date FROM rm_location LEFT JOIN components ON components.component_key = rm_location.components_id LEFT JOIN units On units.units_id = components.c_uom LEFT JOIN admin_login ON admin_login.CustID = rm_location.insert_by LEFT JOIN location_main ON location_main.location_key = rm_location.loc_in WHERE rm_location.company_branch = :branch AND rm_location.in_module = 'PART-CONV' AND rm_location.trans_type = 'INWARD' AND rm_location.components_id = :component ORDER BY rm_location.ID DESC",
    //     {
    //       replacements: { branch: req.branch, component: searchValue },
    //       type: invtDB.QueryTypes.SELECT,
    //     },
    //   );
    // } 
    else {
      return res.json({
        success: false,
        status: "error",
        message: "search method is not valid",
      });
    }

    if (stmt1.length === 0) {
      return res.json({
        success: false,
        status: "error",
        message: "No Data Found" ,
      });
    }

    const transactionIds = stmt1.map((item) => item.in_transaction_id);

    const stmt2 = await invtDB.query(
      "SELECT rm_location.ID, rm_location.components_id, rm_location.in_po_rate, rm_location.insert_date, rm_location.qty, location_main.loc_name, components.c_part_no, components.c_new_part_no, components.c_name, units.units_name, rm_location.out_transaction_id FROM rm_location LEFT JOIN components ON components.component_key = rm_location.components_id LEFT JOIN units On units.units_id = components.c_uom LEFT JOIN location_main ON location_main.location_key = rm_location.loc_out WHERE rm_location.in_module = 'PART-CONV' AND rm_location.trans_type = 'CONSUMPTION' AND rm_location.out_transaction_id IN (:transactions) ORDER BY rm_location.ID DESC",
      {
        replacements: { transactions: transactionIds },
        type: invtDB.QueryTypes.SELECT,
      },
    );

    // Consumed part ka rate: save hua in_po_rate, warna us row tak ka WAR (purani entries me rate save nahi hota tha)
    const { newWeightedAverageRate } = require("../../../helper/utils/newAvgRate");
    for (const row of stmt2) {
      row.avr_rate = Number(row.in_po_rate) > 0
        ? Number(row.in_po_rate)
        : await newWeightedAverageRate(row.components_id, row.insert_date, row.ID);
    }

    // Final part ka weighted average rate — is conversion inward tak (inclusive)
    for (const item of stmt1) {
      item.weighted_rate = await newWeightedAverageRate(item.components_id, item.insert_date, item.ID);
    }

    const result = stmt1.map((item, index) => {
      const relatedStmt2 = stmt2.filter(
        (consumptionItem) =>
          consumptionItem.out_transaction_id === item.in_transaction_id,
      );
      const consumedValue = relatedStmt2.reduce((s, c) => s + (Number(c.qty) || 0) * (Number(c.avr_rate) || 0), 0);

      return {
        serial_no: index + 1,
        final_label: item.c_name,
        final_part: item.c_part_no,
        final_new_part: item.c_new_part_no,
        final_qty: item.qty,
        uom: item.units_name,
        txn_dt: moment(item.insert_date).format("DD-MM-YYYY HH:mm:ss"),
        txn_by: item.user_name,
        txn_id: item.in_transaction_id,
        drop_location: item.loc_name,
        // naye part ka rate = Σ(consumed qty × rate) / final qty
        final_rate: Number(item.qty) > 0 ? consumedValue / Number(item.qty) : 0,
        weighted_rate: item.weighted_rate,
        consumption: relatedStmt2.map((consumptionItem, index) => ({
          serial_no: index + 1,
          uom: consumptionItem.units_name,
          consump_part_code: consumptionItem.c_part_no,
          consump_part_name: consumptionItem.c_name,
          consump_qty: consumptionItem.qty,
          avr_rate: consumptionItem.avr_rate,
          pick_location: consumptionItem.loc_name,
        })),
      };
    });

    return res.json({ success: true, status: "success", data: result });
  } catch (err) {
    return helper.errorResponse(res, err);
  }
});

// GET ALL PART CONVERSION LOCATIONS
router.get("/rm/location", [auth.isAuthorized], async (req, res) => {
  try {
    let stmt1 = await invtDB.query(
      "SELECT locations FROM location_allotted WHERE loc_all_key = :location_key",
      {
        replacements: { location_key: "2026217123155624" },
        type: invtDB.QueryTypes.SELECT,
      },
    );

    let loc_ids = stmt1[0].locations.split(",");
    let locations = [];
    locations = await invtDB.query(
      "SELECT location_key as id , loc_name as text FROM `location_main` WHERE `location_key` IN (:location_defined)",
      {
        replacements: { location_defined: loc_ids },
        type: invtDB.QueryTypes.SELECT,
      },
    );
    return res.json({ success: true, status: "success", data: locations });
  } catch (err) {
    return helper.errorResponse(res, err);
  }
});

module.exports = router;
