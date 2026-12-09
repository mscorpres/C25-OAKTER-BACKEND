-- Without-BOM PR: multi-vendor quotations with two-step approval.
-- Run on the inventory DB (TEST: mscorpres_c25_invt, PROD: c25_ims_invt).

CREATE TABLE IF NOT EXISTS `po_quotation` (
  `ID` INT NOT NULL AUTO_INCREMENT,
  `quotation_id` VARCHAR(64) NULL,
  `company_branch` VARCHAR(64) NOT NULL,
  `txn_session` VARCHAR(16) NULL,
  `project_name` VARCHAR(255) NULL,
  `cost_center` VARCHAR(255) NULL,
  `raise_by` VARCHAR(64) NULL,
  `status` ENUM('PENDING','PROCESSING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
  `payload` LONGTEXT NOT NULL COMMENT 'createPO request body (header vendor), JSON',
  `selected_vendor_id` INT NULL COMMENT 'po_quotation_vendor.ID chosen by approver',
  `po_id` VARCHAR(64) NULL COMMENT 'PR created after step-1 approval',
  `approver_remark` TEXT NULL,
  `approved_by` VARCHAR(128) NULL COMMENT 'approver email (approved from the mail link)',
  `action_token` VARCHAR(64) NULL COMMENT 'secret for the approve/reject links in the approver mail',
  `approved_dt` DATETIME NULL,
  `insert_by` VARCHAR(64) NOT NULL,
  `insert_dt` DATETIME NOT NULL,
  PRIMARY KEY (`ID`),
  UNIQUE KEY `uq_po_quotation_id` (`quotation_id`),
  KEY `idx_po_quotation_status` (`company_branch`, `status`)
);

CREATE TABLE IF NOT EXISTS `po_quotation_vendor` (
  `ID` INT NOT NULL AUTO_INCREMENT,
  `quotation_ref` INT NOT NULL COMMENT 'po_quotation.ID',
  `sort_order` INT NOT NULL DEFAULT 0,
  `vendor_code` VARCHAR(64) NOT NULL,
  `vendor_name` VARCHAR(255) NULL,
  `vendor_branch` VARCHAR(64) NOT NULL,
  `vendor_address` TEXT NULL,
  `gsttype` VARCHAR(4) NOT NULL DEFAULT 'L',
  `rates` LONGTEXT NOT NULL COMMENT 'JSON array of rates, aligned with payload.component',
  `total_value` DECIMAL(18,2) NOT NULL DEFAULT 0,
  `remark` TEXT NULL,
  `attachment_file` VARCHAR(255) NULL,
  `attachment_name` VARCHAR(255) NULL,
  PRIMARY KEY (`ID`),
  KEY `idx_po_quotation_vendor_ref` (`quotation_ref`)
);

-- If the tables were created before the mail-approval change:
-- ALTER TABLE `po_quotation` MODIFY `approved_by` VARCHAR(128) NULL, ADD COLUMN `action_token` VARCHAR(64) NULL AFTER `approved_by`;
