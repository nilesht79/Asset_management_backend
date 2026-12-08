const express = require('express');
const { v4: uuidv4 } = require('uuid');
const Joi = require('joi');

const { connectDB, sql } = require('../../config/database');
const ExcelJS = require('exceljs');
const { validateBody, validateParams, validateQuery, validatePagination, validateUUID } = require('../../middleware/validation');
const { requireRole } = require('../../middleware/permissions');
const { authenticateToken } = require('../../middleware/auth');
const { asyncHandler } = require('../../middleware/error-handler');
const { sendSuccess, sendCreated, sendError, sendNotFound } = require('../../utils/response');
const { getPaginationInfo } = require('../../utils/helpers');
const { roles: USER_ROLES } = require('../../config/auth');

const router = express.Router({ mergeParams: true }); // mergeParams to access :id from parent router

// Apply authentication to all routes
router.use(authenticateToken);

// ============================================================================
// VALIDATION SCHEMAS
// ============================================================================

const bulkAddAssetsSchema = Joi.object({
  asset_ids: Joi.array().items(Joi.string().uuid()).min(1).required()
});

const reconcileAssetSchema = Joi.object({
  reconciliation_status: Joi.string()
    .valid('verified', 'discrepancy', 'missing', 'damaged')
    .required(),
  physical_location: Joi.string().max(255).allow(null, '').optional(),
  physical_condition: Joi.string().max(100).allow(null, '').optional(),
  physical_assigned_to: Joi.string().uuid().allow(null).optional(),
  physical_serial_number: Joi.string().max(100).allow(null, '').optional(),
  physical_status: Joi.string().max(50).allow(null, '').optional(),
  discrepancy_notes: Joi.string().max(5000).allow(null, '').optional()
});

const bulkReconcileSchema = Joi.object({
  asset_ids: Joi.array().items(Joi.string().uuid()).min(1).required(),
  reconciliation_status: Joi.string()
    .valid('verified', 'discrepancy', 'missing', 'damaged')
    .required(),
  physical_location: Joi.string().max(255).allow(null, '').optional(),
  physical_condition: Joi.string().max(100).allow(null, '').optional(),
  physical_assigned_to: Joi.string().uuid().allow(null).optional(),
  physical_serial_number: Joi.string().max(100).allow(null, '').optional(),
  physical_status: Joi.string().max(50).allow(null, '').optional(),
  discrepancy_notes: Joi.string().max(5000).allow(null, '').optional()
});

// ============================================================================
// HELPER FUNCTIONS FOR DISCREPANCY DETECTION
// ============================================================================

/**
 * Detect discrepancies by comparing system snapshot with physical values
 * @param {Object} systemSnapshot - Parsed system snapshot JSON
 * @param {Object} physicalValues - Physical values from reconciliation
 * @param {Object} assetData - Full asset data for additional fields
 * @returns {Array} Array of discrepancy objects
 */
function detectDiscrepancies(systemSnapshot, physicalValues, assetData = {}) {

    console.log('========== DEBUG ==========');
  console.log('SYSTEM SNAPSHOT:', systemSnapshot);
  console.log('PHYSICAL VALUES:', physicalValues);

  console.log('SYSTEM DEPARTMENT:', systemSnapshot.department);
  console.log('PHYSICAL DEPARTMENT:', physicalValues.physical_department);
  const discrepancies = [];

  // Helper to get user display name
  const getUserDisplayName = (userId, userName) => {
    if (userName) return userName;
    if (userId) return `User ID: ${userId}`;
    return 'Unassigned';
  };

  // 1. Location discrepancy
  if (physicalValues.physical_location && systemSnapshot.location_name) {
    if (physicalValues.physical_location.trim() !== systemSnapshot.location_name.trim()) {
      discrepancies.push({
        field_name: 'location',
        field_display_name: 'Location',
        system_value: systemSnapshot.location_name || 'N/A',
        physical_value: physicalValues.physical_location,
        discrepancy_type: 'location_mismatch',
        severity: 'major'
      });
    }
  }

  // 2. Condition discrepancy
  if (physicalValues.physical_condition && systemSnapshot.condition_status) {
    if (physicalValues.physical_condition.toLowerCase() !== systemSnapshot.condition_status.toLowerCase()) {
      // Determine severity based on condition change
      let severity = 'minor';
      const badConditions = ['damaged', 'poor', 'broken', 'faulty'];
      if (badConditions.includes(physicalValues.physical_condition.toLowerCase())) {
        severity = 'critical';
      }

      discrepancies.push({
        field_name: 'condition',
        field_display_name: 'Condition Status',
        system_value: systemSnapshot.condition_status || 'N/A',
        physical_value: physicalValues.physical_condition,
        discrepancy_type: 'condition_changed',
        severity: severity
      });
    }
  }

  // 3. Assignment discrepancy
  if (physicalValues.physical_assigned_to && systemSnapshot.assigned_to) {
    if (physicalValues.physical_assigned_to !== systemSnapshot.assigned_to) {
      discrepancies.push({
        field_name: 'assigned_to',
        field_display_name: 'Assigned To',
        system_value: getUserDisplayName(systemSnapshot.assigned_to, assetData.assigned_user_name),
        physical_value: getUserDisplayName(physicalValues.physical_assigned_to, physicalValues.physical_assigned_to_name),
        discrepancy_type: 'assignment_mismatch',
        severity: 'major'
      });
    }
  }

  // 4. Serial number discrepancy
  if (physicalValues.physical_serial_number && systemSnapshot.serial_number) {
    if (physicalValues.physical_serial_number.trim() !== systemSnapshot.serial_number.trim()) {
      discrepancies.push({
        field_name: 'serial_number',
        field_display_name: 'Serial Number',
        system_value: systemSnapshot.serial_number || 'N/A',
        physical_value: physicalValues.physical_serial_number,
        discrepancy_type: 'serial_number_mismatch',
        severity: 'critical'
      });
    }
  }

  // 5. Status discrepancy
  if (physicalValues.physical_status && systemSnapshot.status) {
    if (physicalValues.physical_status.toLowerCase() !== systemSnapshot.status.toLowerCase()) {
      discrepancies.push({
        field_name: 'status',
        field_display_name: 'Asset Status',
        system_value: systemSnapshot.status || 'N/A',
        physical_value: physicalValues.physical_status,
        discrepancy_type: 'status_mismatch',
        severity: 'major'
      });
    }
  }


  // 6. Department discrepancy
if (
  physicalValues.physical_department &&
  systemSnapshot.department
) {
  if (
    physicalValues.physical_department.trim().toLowerCase() !==
    systemSnapshot.department.trim().toLowerCase()
  ) {
    discrepancies.push({
      field_name: 'department',
      field_display_name: 'Department',
      system_value: systemSnapshot.department,
      physical_value: physicalValues.physical_department,
      discrepancy_type: 'department_mismatch',
      severity: 'major'
    });
  }
}

  return discrepancies;
}

/**
 * Insert discrepancies into database
 * @param {Object} transaction - SQL transaction
 * @param {String} reconciliationRecordId - Reconciliation record UUID
 * @param {Array} discrepancies - Array of discrepancy objects
 * @param {String} detectedBy - User UUID who detected the discrepancies
 * @returns {Promise<Number>} Number of discrepancies inserted
 */
async function insertDiscrepancies(transaction, reconciliationRecordId, discrepancies, detectedBy) {
  if (!discrepancies || discrepancies.length === 0) {
    return 0;
  }

  for (const disc of discrepancies) {
    const discrepancyId = uuidv4();

    await transaction.request()
      .input('id', sql.UniqueIdentifier, discrepancyId)
      .input('reconciliationRecordId', sql.UniqueIdentifier, reconciliationRecordId)
      .input('fieldName', sql.VarChar(100), disc.field_name)
      .input('fieldDisplayName', sql.VarChar(200), disc.field_display_name)
      .input('systemValue', sql.NVarChar(500), disc.system_value || null)
      .input('physicalValue', sql.NVarChar(500), disc.physical_value || null)
      .input('discrepancyType', sql.VarChar(50), disc.discrepancy_type)
      .input('severity', sql.VarChar(20), disc.severity)
      .input('detectedBy', sql.UniqueIdentifier, detectedBy)
      .query(`
        INSERT INTO RECONCILIATION_DISCREPANCIES (
          id, reconciliation_record_id, field_name, field_display_name,
          system_value, physical_value, discrepancy_type, severity,
          detected_by, detected_at, created_at, updated_at
        )
        VALUES (
          @id, @reconciliationRecordId, @fieldName, @fieldDisplayName,
          @systemValue, @physicalValue, @discrepancyType, @severity,
          @detectedBy, GETUTCDATE(), GETUTCDATE(), GETUTCDATE()
        )
      `);
  }

  // Update has_discrepancies flag
  await transaction.request()
    .input('reconciliationRecordId', sql.UniqueIdentifier, reconciliationRecordId)
    .query(`
      UPDATE RECONCILIATION_RECORDS
      SET has_discrepancies = 1, updated_at = GETUTCDATE()
      WHERE id = @reconciliationRecordId
    `);

  return discrepancies.length;
}


// // GET /reconciliations/:id/assets/export
// router.get(
//   '/export',
//   requireRole([
//     USER_ROLES.ADMIN,
//     USER_ROLES.SUPERADMIN,
//     USER_ROLES.ENGINEER,
//     USER_ROLES.COORDINATOR
//   ]),
//   asyncHandler(async (req, res) => {
//     const { id: reconciliationId } = req.params;
//     const {
//       search,
//       status,
//       reconciliation_status,
//       department_id
//     } = req.query;

//     const pool = await connectDB();

//     const check = await pool.request()
//       .input('id', sql.UniqueIdentifier, reconciliationId)
//       .query(`
//         SELECT reconciliation_name
//         FROM RECONCILIATION_PROCESSES
//         WHERE id = @id AND is_active = 1
//       `);

//     if (!check.recordset.length) {
//       return sendNotFound(res, 'Reconciliation process not found');
//     }

//     let whereClause = `
//       a.is_active = 1
//       AND (a.is_standby_asset = 0 OR a.is_standby_asset IS NULL)
//     `;

//     const request = pool.request()
//       .input('reconciliationId', sql.UniqueIdentifier, reconciliationId);

//     if (search && search.trim()) {
//       whereClause += `
//         AND (
//           a.asset_tag LIKE @search
//           OR p.name LIKE @search
//           OR p.model LIKE @search
//           OR a.serial_number LIKE @search
//           OR u.first_name LIKE @search
//           OR u.last_name LIKE @search
//           OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
//           OR u.email LIKE @search
//           OR d.department_name LIKE @search
//           OR l.name LIKE @search
//         )
//       `;

//       request.input(
//         'search',
//         sql.VarChar(255),
//         `%${search.trim()}%`
//       );
//     }

//     if (status) {
//       whereClause += ' AND a.status = @status';
//       request.input('status', sql.VarChar(20), status);
//     }

//     if (reconciliation_status) {
//       whereClause += `
//         AND rr.reconciliation_status = @reconciliationStatus
//       `;
//       request.input(
//         'reconciliationStatus',
//         sql.VarChar(50),
//         reconciliation_status
//       );
//     }

//     if (department_id) {
//       whereClause += ' AND u.department_id = @departmentId';
//       request.input(
//         'departmentId',
//         sql.UniqueIdentifier,
//         department_id
//       );
//     }

//     const result = await request.query(`
//       SELECT
//         p.name AS [Product],
//         p.model AS [Model],
//         a.serial_number AS [Serial No],
//         CONCAT(u.first_name, ' ', u.last_name) AS [Assigned To],
//         u.email AS [Email],
//         d.department_name AS [Department],
//         CONCAT(
//           l.name,
//           CASE
//             WHEN l.floor IS NOT NULL
//               AND LTRIM(RTRIM(CAST(l.floor AS VARCHAR(20)))) <> ''
//             THEN ' - Floor ' + CAST(l.floor AS VARCHAR(20))
//             ELSE ''
//           END
//         ) AS [Location],
//         CASE a.status
//           WHEN 'available' THEN 'Available'
//           WHEN 'assigned' THEN 'Assigned'
//           WHEN 'in_use' THEN 'In Use'
//           WHEN 'under_repair' THEN 'Under Repair'
//           ELSE a.status
//         END AS [Asset Status],
//         CASE
//           WHEN rr.reconciliation_status IS NULL THEN 'Pending'
//           WHEN rr.reconciliation_status = 'verified' THEN 'Verified'
//           WHEN rr.reconciliation_status = 'pending' THEN 'Pending'
//           WHEN rr.reconciliation_status = 'discrepancy' THEN 'Discrepancy'
//           WHEN rr.reconciliation_status = 'missing' THEN 'Missing'
//           WHEN rr.reconciliation_status = 'damaged' THEN 'Damaged'
//           ELSE rr.reconciliation_status
//         END AS [Reconciliation Status],
//         reconciler.first_name + ' ' + reconciler.last_name
//           AS [Reconciled By],
//         rr.reconciled_at AS [Reconciled At]
//       FROM assets a
//       LEFT JOIN products p ON a.product_id = p.id
//       LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
//       LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
//       LEFT JOIN locations l ON a.location_id = l.id
//       LEFT JOIN RECONCILIATION_RECORDS rr
//         ON rr.asset_id = a.id
//         AND rr.reconciliation_id = @reconciliationId
//       LEFT JOIN USER_MASTER reconciler
//         ON rr.reconciled_by = reconciler.user_id
//       WHERE ${whereClause}
//       ORDER BY a.created_at DESC
//     `);

//     // Escape CSV values safely for Excel.
//     const escapeCsv = (value) => {
//       if (value === null || value === undefined) return '""';

//       return `"${String(value).replace(/"/g, '""')}"`;
//     };

//     const headers = result.recordset.length
//       ? Object.keys(result.recordset[0])
//       : [
//           'Product', 'Model', 'Asset ID', 'Serial No',
//           'Assigned To', 'Email', 'Department', 'Location',
//           'Asset Status', 'Reconciliation Status',
//           'Reconciled By', 'Reconciled At'
//         ];

//     const csv = [
//       headers.map(escapeCsv).join(','),
//       ...result.recordset.map(row =>
//         headers.map(header => escapeCsv(row[header])).join(',')
//       )
//     ].join('\r\n');

//     const filename =
//       `reconciliation_assets_${new Date().toISOString().slice(0, 10)}.csv`;

//     res.setHeader('Content-Type', 'text/csv; charset=utf-8');
//     res.setHeader(
//       'Content-Disposition',
//       `attachment; filename="${filename}"`
//     );

//     // BOM helps Excel recognize UTF-8.
//     res.send('\uFEFF' + csv);
//   })
// );



/* GET /reconciliations/:id/assets/export */
router.get(
  '/export',
  requireRole([
    USER_ROLES.ADMIN,
    USER_ROLES.SUPERADMIN,
    USER_ROLES.ENGINEER,
    USER_ROLES.COORDINATOR
  ]),
  asyncHandler(async (req, res) => {
    const { id: reconciliationId } = req.params;
    const {
      search,
      status,
      reconciliation_status
    } = req.query;

    const pool = await connectDB();

    // Validate reconciliation process
    const check = await pool.request()
      .input('id', sql.UniqueIdentifier, reconciliationId)
      .query(`
        SELECT reconciliation_name
        FROM RECONCILIATION_PROCESSES
        WHERE id = @id AND is_active = 1
      `);

    if (!check.recordset.length) {
      return sendNotFound(res, 'Reconciliation process not found');
    }

    let whereClause = `
      a.is_active = 1
      AND (a.is_standby_asset = 0 OR a.is_standby_asset IS NULL)
    `;

    const request = pool.request()
      .input(
        'reconciliationId',
        sql.UniqueIdentifier,
        reconciliationId
      );

    // Search across asset and employee fields
    // if (search && search.trim()) {
    //   whereClause += `
    //     AND (
    //       a.asset_tag LIKE @search
    //       OR p.name LIKE @search
    //       OR p.model LIKE @search
    //       OR a.serial_number LIKE @search
    //       OR u.first_name LIKE @search
    //       OR u.last_name LIKE @search
    //       OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
    //       OR u.email LIKE @search
    //       OR l.name LIKE @search
    //     )
    //   `;

    //   request.input(
    //     'search',
    //     sql.VarChar(255),
    //     `%${search.trim()}%`
    //   );
    // }

    if (search && search.trim()) {
  whereClause += `
    AND (
      a.asset_tag LIKE @search
      OR p.name LIKE @search
      OR p.model LIKE @search
      OR a.serial_number LIKE @search
      OR u.first_name LIKE @search
      OR u.last_name LIKE @search
      OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
      OR u.employee_id LIKE @search
      OR u.email LIKE @search
      OR d.department_name LIKE @search
      OR l.name LIKE @search
      OR CAST(l.floor AS VARCHAR(20)) LIKE @search
    )
  `;

  request.input(
  'search',
  sql.VarChar(255),
  `%${search.trim()}%`
);
}

    if (status) {
      whereClause += ' AND a.status = @status';
      request.input('status', sql.VarChar(20), status);
    }

    if (reconciliation_status) {
      whereClause += `
        AND rr.reconciliation_status = @reconciliationStatus
      `;
      request.input(
        'reconciliationStatus',
        sql.VarChar(50),
        reconciliation_status
      );
    }

    // Fetch all matching records, without pagination
    const result = await request.query(`
      SELECT
        p.name AS [Product],
        p.model AS [Model],
        a.serial_number AS [Serial No],
        CONCAT(u.first_name, ' ', u.last_name) AS [Assigned To],
        u.email AS [Email],
        d.department_name AS [Department],
        CONCAT(
          l.name,
          CASE
            WHEN l.floor IS NOT NULL
              AND LTRIM(RTRIM(CAST(l.floor AS VARCHAR(20)))) <> ''
            THEN ' - Floor ' + CAST(l.floor AS VARCHAR(20))
            ELSE ''
          END
        ) AS [Location],
        CASE a.status
          WHEN 'available' THEN 'Available'
          WHEN 'assigned' THEN 'Assigned'
          WHEN 'in_use' THEN 'In Use'
          WHEN 'under_repair' THEN 'Under Repair'
          ELSE a.status
        END AS [Asset Status],
        CASE
          WHEN rr.reconciliation_status IS NULL THEN 'Pending'
          WHEN rr.reconciliation_status = 'verified' THEN 'Verified'
          WHEN rr.reconciliation_status = 'pending' THEN 'Pending'
          WHEN rr.reconciliation_status = 'discrepancy' THEN 'Discrepancy'
          WHEN rr.reconciliation_status = 'missing' THEN 'Missing'
          WHEN rr.reconciliation_status = 'damaged' THEN 'Damaged'
          ELSE rr.reconciliation_status
        END AS [Reconciliation Status],
        CONCAT(
          reconciler.first_name,
          ' ',
          reconciler.last_name
        ) AS [Reconciled By],
        rr.reconciled_at AS [Reconciled At]
      FROM assets a
      LEFT JOIN products p
        ON a.product_id = p.id
      LEFT JOIN USER_MASTER u
        ON a.assigned_to = u.user_id
        LEFT JOIN DEPARTMENT_MASTER d
  ON u.department_id = d.department_id
      LEFT JOIN locations l
        ON a.location_id = l.id
      LEFT JOIN RECONCILIATION_RECORDS rr
        ON rr.asset_id = a.id
        AND rr.reconciliation_id = @reconciliationId
      LEFT JOIN USER_MASTER reconciler
        ON rr.reconciled_by = reconciler.user_id
      WHERE ${whereClause}
      ORDER BY a.created_at DESC
    `);

    // Create a genuine Excel workbook
    const workbook = new ExcelJS.Workbook();

    workbook.creator = 'PolePlus Unified ITSM Platform';
    workbook.created = new Date();

    const worksheet = workbook.addWorksheet(
      'Reconciliation Assets'
    );

    // Department and Asset ID are intentionally excluded
    worksheet.columns = [
      { header: 'Product', key: 'Product', width: 28 },
      { header: 'Model', key: 'Model', width: 22 },
      { header: 'Serial No', key: 'Serial No', width: 24 },
      { header: 'Assigned To', key: 'Assigned To', width: 28 },
      { header: 'Email', key: 'Email', width: 34 },
      { header: 'Department', key: 'Department', width: 22 },
      { header: 'Location', key: 'Location', width: 30 },
      { header: 'Asset Status', key: 'Asset Status', width: 18 },
      {
        header: 'Reconciliation Status',
        key: 'Reconciliation Status',
        width: 25
      },
      { header: 'Reconciled By', key: 'Reconciled By', width: 28 },
      {
        header: 'Reconciled At',
        key: 'Reconciled At',
        width: 32
      }
    ];

    result.recordset.forEach(record => {
      worksheet.addRow({
        Product: record.Product,
        Model: record.Model,
        'Serial No': record['Serial No'],
        'Assigned To': record['Assigned To'],
        Email: record.Email,
        Department: record.Department,
        Location: record.Location,
        'Asset Status': record['Asset Status'],
        'Reconciliation Status': record['Reconciliation Status'],
        'Reconciled By': record['Reconciled By'],
        'Reconciled At': record['Reconciled At']
          ? new Date(record['Reconciled At'])
          : null
      });
    });

    // Format header
    const headerRow = worksheet.getRow(1);
    headerRow.height = 24;
    headerRow.font = {
      bold: true,
      color: { argb: 'FFFFFFFF' }
    };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1F4E78' }
    };
    headerRow.alignment = {
      vertical: 'middle',
      horizontal: 'center'
    };

    // Keep headers visible while scrolling
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];

    // Format dates and cell borders
    worksheet.getColumn('Reconciled At').numFmt =
      'dd-mmm-yyyy hh:mm';

    worksheet.eachRow((row, rowNumber) => {
      row.alignment = { vertical: 'middle' };

      if (rowNumber > 1) {
        row.eachCell(cell => {
          cell.border = {
            bottom: {
              style: 'thin',
              color: { argb: 'FFD9E2F3' }
            }
          };
        });
      }
    });

    // Send XLSX file
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );

    res.setHeader(
      'Content-Disposition',
      'attachment; filename="reconciliation_assets.xlsx"'
    );

    await workbook.xlsx.write(res);
    res.end();
  })
);

// ============================================================================
// GET /reconciliations/:id/assets/department-history
// Department change history - Admin and SuperAdmin only
// ============================================================================
router.get(
  '/department-history',
  requireRole([
    USER_ROLES.ADMIN,
    USER_ROLES.SUPERADMIN
  ]),
  asyncHandler(async (req, res) => {
    const { id: reconciliationId } = req.params;

    const pool = await connectDB();

    // Get assets belonging to this reconciliation
    const assetsResult = await pool.request()
      .input(
        'reconciliationId',
        sql.UniqueIdentifier,
        reconciliationId
      )
      // .query(`
      //   SELECT DISTINCT
      //     a.id,
      //     a.asset_tag,
      //     a.serial_number,
      //     a.activity_history
      //   FROM assets a
      //   INNER JOIN RECONCILIATION_RECORDS rr
      //     ON rr.asset_id = a.id
      //   WHERE rr.reconciliation_id = @reconciliationId
      //     AND a.is_active = 1
      //     AND a.activity_history IS NOT NULL
      // `);

    .query(`
  SELECT DISTINCT
    a.id,
    a.asset_tag,
    a.serial_number,
    a.assigned_to,
    a.activity_history
  FROM assets a
  INNER JOIN RECONCILIATION_RECORDS rr
    ON rr.asset_id = a.id
  WHERE rr.reconciliation_id = @reconciliationId
    AND a.is_active = 1
    AND a.activity_history IS NOT NULL
`);

    const historyRows = [];
    const departmentIds = new Set();

    // Read activity history from each asset
    // for (const asset of assetsResult.recordset) {
    //   let activities = [];

    // Read activity history from each asset
for (const asset of assetsResult.recordset) {

  // Fallback for older history entries without assigned_user snapshot
  let currentAssignedUser = {
    user_name: 'N/A',
    employee_id: 'N/A'
  };

  if (asset.assigned_to) {
    const userResult = await pool.request()
      .input(
        'userId',
        sql.UniqueIdentifier,
        asset.assigned_to
      )
      .query(`
        SELECT
          first_name,
          last_name,
          employee_id
        FROM USER_MASTER
        WHERE user_id = @userId
      `);

    if (userResult.recordset.length > 0) {
      const user = userResult.recordset[0];

      currentAssignedUser = {
        user_name:
          `${user.first_name || ''} ${user.last_name || ''}`.trim() || 'N/A',

        employee_id: user.employee_id || 'N/A'
      };
    }
  }

  let activities = [];

      try {
        activities = JSON.parse(asset.activity_history || '[]');

        if (!Array.isArray(activities)) {
          activities = [];
        }
      } catch (error) {
        console.error(
          'Failed to parse department history for asset:',
          asset.id,
          error.message
        );

        continue;
      }

      for (const activity of activities) {
        const departmentChange =
          activity.changes?.department_id;

        // Only show department changes made by Engineers
        if (
          !departmentChange ||
          String(activity.user_role || '').toLowerCase() !== 'engineer'
        ) {
          continue;
        }

        const previousDepartmentId = departmentChange.old || null;
        const updatedDepartmentId = departmentChange.new || null;

        if (previousDepartmentId) {
          departmentIds.add(previousDepartmentId);
        }

        if (updatedDepartmentId) {
          departmentIds.add(updatedDepartmentId);
        }

        // const assignedUser = activity.changes?.assigned_user || {};

        // historyRows.push({
        //   asset_id: asset.id,
        //   user_name: assignedUser.user_name || 'N/A',
        //   employee_id: assignedUser.employee_id || 'N/A',
        //   previous_department_id: previousDepartmentId,
        //   updated_department_id: updatedDepartmentId,
        //   changed_at: activity.date,
        //   engineer_name: activity.user_name || 'N/A'
        // });

        const assignedUser = activity.changes?.assigned_user || {};

historyRows.push({
  asset_id: asset.id,
  asset_tag: asset.asset_tag || 'N/A',
  serial_number: asset.serial_number || 'N/A',

  // Prefer historical snapshot; fallback for older records
  user_name:
    assignedUser.user_name || currentAssignedUser.user_name,

  employee_id:
    assignedUser.employee_id || currentAssignedUser.employee_id,

  previous_department_id: previousDepartmentId,
  updated_department_id: updatedDepartmentId,
  changed_at: activity.date,
  engineer_name: activity.user_name || 'N/A'
});
      }
    }

    // Get department names
    const departmentMap = new Map();

    if (departmentIds.size > 0) {
      const departmentRequest = pool.request();

      const placeholders = [...departmentIds].map(
        (departmentId, index) => {
          departmentRequest.input(
            `department${index}`,
            sql.UniqueIdentifier,
            departmentId
          );

          return `@department${index}`;
        }
      );

      const departmentResult = await departmentRequest.query(`
        SELECT
          department_id,
          department_name
        FROM DEPARTMENT_MASTER
        WHERE department_id IN (${placeholders.join(', ')})
      `);

      departmentResult.recordset.forEach(department => {
        departmentMap.set(
          String(department.department_id).toLowerCase(),
          department.department_name
        );
      });
    }

    // Prepare final response
    // const departmentHistory = historyRows.map(row => ({
    //   serial_number: row.serial_number,
    //   user_name: row.user_name,
    //   employee_id: row.employee_id,

    //   previous_department: row.previous_department_id
    //     ? departmentMap.get(
    //         String(row.previous_department_id).toLowerCase()
    //       ) || 'N/A'
    //     : 'N/A',

    //   updated_department: row.updated_department_id
    //     ? departmentMap.get(
    //         String(row.updated_department_id).toLowerCase()
    //       ) || 'N/A'
    //     : 'N/A',

    //   changed_at: row.changed_at,
    //   engineer_name: row.engineer_name
    // }));

    const departmentHistory = historyRows.map(row => ({
  asset_id: row.asset_id,
  asset_tag: row.asset_tag,
  serial_number: row.serial_number,

  user_name: row.user_name,
  employee_id: row.employee_id,

  previous_department: row.previous_department_id
    ? departmentMap.get(
        String(row.previous_department_id).toLowerCase()
      ) || 'N/A'
    : 'N/A',

  updated_department: row.updated_department_id
    ? departmentMap.get(
        String(row.updated_department_id).toLowerCase()
      ) || 'N/A'
    : 'N/A',

  changed_at: row.changed_at,
  engineer_name: row.engineer_name
}));

    // Latest changes first
    departmentHistory.sort(
      (a, b) =>
        new Date(b.changed_at) - new Date(a.changed_at)
    );

    return sendSuccess(
      res,
      departmentHistory,
      'Department change history retrieved successfully'
    );
  })
);


// ============================================================================
// ROUTE: GET /reconciliations/:id/assets
// Get all assets for a reconciliation process (similar to asset inventory)
// Access: Admin, SuperAdmin, Engineer
// ============================================================================
router.get('/',
  requireRole([USER_ROLES.ADMIN, USER_ROLES.SUPERADMIN, USER_ROLES.ENGINEER, USER_ROLES.COORDINATOR]),
  validatePagination,
  asyncHandler(async (req, res) => {
    const { id: reconciliationId } = req.params;
    const { page, limit, offset, sortBy, sortOrder } = req.pagination;
    const {
      search,
      status,
      reconciliation_status,
      category_id,
      location_id,
      assigned_to,
      department_id
    } = req.query;

    const pool = await connectDB();

    // Verify reconciliation exists
    const reconciliationCheck = await pool.request()
      .input('id', sql.UniqueIdentifier, reconciliationId)
      .query('SELECT id FROM RECONCILIATION_PROCESSES WHERE id = @id AND is_active = 1');

    if (reconciliationCheck.recordset.length === 0) {
      return sendNotFound(res, 'Reconciliation process not found');
    }

    // Build WHERE clause
    let whereClause = 'a.is_active = 1 AND (a.is_standby_asset = 0 OR a.is_standby_asset IS NULL)';
    const params = [];

    // if (search) {
    //   whereClause += ' AND (a.asset_tag LIKE @search OR p.name LIKE @search OR a.serial_number LIKE @search)';
    //   params.push({ name: 'search', type: sql.VarChar(255), value: `%${search}%` });
    // }

//     if (search && search.trim()) {
//   whereClause += `
//     AND (
//       a.asset_tag LIKE @search
//       OR p.name LIKE @search
//       OR p.model LIKE @search
//       OR a.serial_number LIKE @search
//       OR u.first_name LIKE @search
//       OR u.last_name LIKE @search
//       OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
//       OR u.email LIKE @search
//       OR d.department_name LIKE @search
//       OR l.name LIKE @search
//       OR CAST(l.floor AS VARCHAR(20)) LIKE @search
//     )
//   `;

//   params.push({
//     name: 'search',
//     type: sql.VarChar(255),
//     value: `%${search.trim()}%`
//   });
// }

          if (search && search.trim()) {
        whereClause += `
          AND (
            a.asset_tag LIKE @search
            OR p.name LIKE @search
            OR p.model LIKE @search
            OR a.serial_number LIKE @search
            OR u.first_name LIKE @search
            OR u.last_name LIKE @search
            OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
            OR u.employee_id LIKE @search
            OR u.email LIKE @search
            OR d.department_name LIKE @search
            OR l.name LIKE @search
            OR CAST(l.floor AS VARCHAR(20)) LIKE @search
          )
        `;
      
        params.push({
          name: 'search',
          type: sql.VarChar(255),
          value: `%${search.trim()}%`
        });
      }

    if (status) {
      whereClause += ' AND a.status = @status';
      params.push({ name: 'status', type: sql.VarChar(20), value: status });
    }

    if (category_id) {
      whereClause += ' AND p.category_id = @categoryId';
      params.push({ name: 'categoryId', type: sql.UniqueIdentifier, value: category_id });
    }

    if (location_id) {
      whereClause += ' AND u.location_id = @locationId';
      params.push({ name: 'locationId', type: sql.UniqueIdentifier, value: location_id });
    }

    if (assigned_to) {
      whereClause += ' AND a.assigned_to = @assignedTo';
      params.push({ name: 'assignedTo', type: sql.UniqueIdentifier, value: assigned_to });
    }

    if (reconciliation_status) {
      whereClause += ' AND rr.reconciliation_status = @reconciliationStatus';
      params.push({ name: 'reconciliationStatus', type: sql.VarChar(50), value: reconciliation_status });
    }

    if (department_id) {
      whereClause += ' AND u.department_id = @departmentId';
      params.push({ name: 'departmentId', type: sql.UniqueIdentifier, value: department_id });
    }

    // Build ORDER BY clause
    const validSortColumns = {
      asset_tag: 'a.asset_tag',
      product_name: 'p.name',
      status: 'a.status',
      created_at: 'a.created_at',
      reconciliation_status: 'rr.reconciliation_status'
    };
    const orderByColumn = validSortColumns[sortBy] || 'a.created_at';
    const orderDirection = sortOrder === 'asc' ? 'ASC' : 'DESC';

    // Count total records
    let countRequest = pool.request()
      .input('reconciliationId', sql.UniqueIdentifier, reconciliationId);
    params.forEach(param => countRequest.input(param.name, param.type, param.value));

    // const countResult = await countRequest.query(`
    //   SELECT COUNT(*) as total
    //   FROM assets a
    //   LEFT JOIN products p ON a.product_id = p.id
    //   LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
    //   LEFT JOIN RECONCILIATION_RECORDS rr ON rr.asset_id = a.id AND rr.reconciliation_id = @reconciliationId
    //   WHERE ${whereClause}
    // `);

    const countResult = await countRequest.query(`
  SELECT COUNT(*) AS total
  FROM assets a
  LEFT JOIN products p
    ON a.product_id = p.id
  LEFT JOIN USER_MASTER u
    ON a.assigned_to = u.user_id
  LEFT JOIN DEPARTMENT_MASTER d
    ON u.department_id = d.department_id
  LEFT JOIN locations l
    ON a.location_id = l.id
  LEFT JOIN RECONCILIATION_RECORDS rr
    ON rr.asset_id = a.id
    AND rr.reconciliation_id = @reconciliationId
  WHERE ${whereClause}
`);
    
    const total = countResult.recordset[0].total;

    // Fetch paginated data with reconciliation status
    let dataRequest = pool.request()
      .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
      .input('limit', sql.Int, limit)
      .input('offset', sql.Int, offset);

    params.forEach(param => dataRequest.input(param.name, param.type, param.value));

    const result = await dataRequest.query(`
      SELECT
        a.*,
        p.name as product_name,
        p.model as product_model,
        p.category_id,
        c.name as category_name,
        CONCAT(u.first_name, ' ', u.last_name) as assigned_user_name,
        u.email as assigned_user_email,
        d.department_name as department,
        CONCAT(
            l.name,
            CASE
                WHEN l.floor IS NOT NULL
                     AND LTRIM(RTRIM(CAST(l.floor AS VARCHAR(20)))) <> ''
                THEN ' - Floor ' + CAST(l.floor AS VARCHAR(20))
                ELSE ''
            END
        ) AS location_name,
        
        l.building AS location_building,
        l.floor AS location_floor,
        l.address AS location_address,
        -- Reconciliation record data
        rr.id as reconciliation_record_id,
        rr.reconciliation_status,
        rr.physical_location,
        rr.physical_condition,
        rr.physical_assigned_to,
        rr.discrepancy_notes,
        rr.reconciled_by,
        rr.reconciled_at,
        CONCAT(reconciler.first_name, ' ', reconciler.last_name) as reconciled_by_name,
        CASE WHEN rr.id IS NULL THEN 0 ELSE 1 END as is_reconciled
      FROM assets a
      LEFT JOIN products p ON a.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
      LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
      LEFT JOIN locations l ON a.location_id = l.id
      LEFT JOIN RECONCILIATION_RECORDS rr ON rr.asset_id = a.id AND rr.reconciliation_id = @reconciliationId
      LEFT JOIN USER_MASTER reconciler ON rr.reconciled_by = reconciler.user_id
      WHERE ${whereClause}
      ORDER BY ${orderByColumn} ${orderDirection}
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY
    `);

    sendSuccess(res, {
      assets: result.recordset,
      pagination: getPaginationInfo(page, limit, total)
    }, 'Assets retrieved successfully');
  })
);

// ============================================================================
// ROUTE: POST /reconciliations/:id/assets/bulk
// Add multiple assets to reconciliation (creates pending records)
// Access: Admin, SuperAdmin, Engineer
// ============================================================================
router.post('/bulk',
  requireRole([USER_ROLES.ADMIN, USER_ROLES.SUPERADMIN, USER_ROLES.ENGINEER, USER_ROLES.COORDINATOR]),
  validateBody(bulkAddAssetsSchema),
  asyncHandler(async (req, res) => {
    const { id: reconciliationId } = req.params;
    const { asset_ids } = req.body;

    const pool = await connectDB();

    // Verify reconciliation exists and is in correct status
    const reconciliationCheck = await pool.request()
      .input('id', sql.UniqueIdentifier, reconciliationId)
      .query('SELECT id, status FROM RECONCILIATION_PROCESSES WHERE id = @id AND is_active = 1');

    if (reconciliationCheck.recordset.length === 0) {
      return sendNotFound(res, 'Reconciliation process not found');
    }

    const reconciliation = reconciliationCheck.recordset[0];
    if (reconciliation.status === 'completed') {
      return sendError(res, 'Cannot add assets to a completed reconciliation', 400);
    }

    // Get current asset snapshot for each asset
    const transaction = pool.transaction();
    await transaction.begin();

    try {
      let addedCount = 0;
      let skippedCount = 0;

      for (const assetId of asset_ids) {
        // Check if asset exists
        const assetResult = await transaction.request()
          .input('assetId', sql.UniqueIdentifier, assetId)
          .query(`
            SELECT
              a.*,
              p.name as product_name,
              p.model as product_model,
              CONCAT(u.first_name, ' ', u.last_name) as assigned_user_name
            FROM assets a
            LEFT JOIN products p ON a.product_id = p.id
            LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
            WHERE a.id = @assetId AND a.is_active = 1
          `);

        if (assetResult.recordset.length === 0) {
          skippedCount++;
          continue;
        }

        const asset = assetResult.recordset[0];

        // Check if already added to this reconciliation
        const existingRecord = await transaction.request()
          .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
          .input('assetId', sql.UniqueIdentifier, assetId)
          .query(`
            SELECT id FROM RECONCILIATION_RECORDS
            WHERE reconciliation_id = @reconciliationId AND asset_id = @assetId
          `);

        if (existingRecord.recordset.length > 0) {
          skippedCount++;
          continue;
        }

        // Create system snapshot as JSON string
        const systemSnapshot = JSON.stringify({
          asset_tag: asset.asset_tag,
          serial_number: asset.serial_number,
          status: asset.status,
          condition_status: asset.condition_status,
          assigned_to: asset.assigned_to,
          assigned_user_name: asset.assigned_user_name,
          product_name: asset.product_name,
          product_model: asset.product_model,
          snapshot_time: new Date().toISOString()
        });

        // Insert reconciliation record
        const recordId = uuidv4();
        await transaction.request()
          .input('id', sql.UniqueIdentifier, recordId)
          .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
          .input('assetId', sql.UniqueIdentifier, assetId)
          .input('systemSnapshot', sql.NVarChar(sql.MAX), systemSnapshot)
          .query(`
            INSERT INTO RECONCILIATION_RECORDS (
              id, reconciliation_id, asset_id, reconciliation_status, system_snapshot
            )
            VALUES (
              @id, @reconciliationId, @assetId, 'pending', @systemSnapshot
            )
          `);

        addedCount++;
      }

      // Update total_assets count in reconciliation process
      await transaction.request()
        .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
        .query(`
          UPDATE RECONCILIATION_PROCESSES
          SET total_assets = (
            SELECT COUNT(*) FROM RECONCILIATION_RECORDS
            WHERE reconciliation_id = @reconciliationId
          )
          WHERE id = @reconciliationId
        `);

      await transaction.commit();

      sendSuccess(res, {
        added_count: addedCount,
        skipped_count: skippedCount,
        total_requested: asset_ids.length
      }, `Successfully added ${addedCount} assets to reconciliation`);

    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  })
);

// ============================================================================
// ROUTE: PUT /reconciliations/:id/assets/:assetId/reconcile
// Reconcile a single asset
// Access: Admin, SuperAdmin, Engineer
// ============================================================================
router.put('/:assetId/reconcile',
  requireRole([USER_ROLES.ADMIN, USER_ROLES.SUPERADMIN, USER_ROLES.ENGINEER, USER_ROLES.COORDINATOR]),
  validateUUID('assetId'),
  validateBody(reconcileAssetSchema),
  asyncHandler(async (req, res) => {
    const { id: reconciliationId, assetId } = req.params;
    // const {
    //   reconciliation_status,
    //   physical_location,
    //   physical_condition,
    //   physical_assigned_to,
    //   physical_serial_number,
    //   physical_status,
    //   discrepancy_notes
    // } = req.body;
    const {
        reconciliation_status,
        physical_location,
        physical_condition,
        physical_assigned_to,
        physical_serial_number,
        physical_status,
        physical_department,
        discrepancy_notes
      } = req.body;
    const userId = req.user.id;

    const pool = await connectDB();

    // Verify reconciliation exists and is in progress
    const reconciliationCheck = await pool.request()
      .input('id', sql.UniqueIdentifier, reconciliationId)
      .query('SELECT id, status FROM RECONCILIATION_PROCESSES WHERE id = @id AND is_active = 1');

    if (reconciliationCheck.recordset.length === 0) {
      return sendNotFound(res, 'Reconciliation process not found');
    }

    const reconciliation = reconciliationCheck.recordset[0];
    if (reconciliation.status !== 'in_progress') {
      return sendError(res, 'Reconciliation must be in progress to reconcile assets', 400);
    }

    // Check if asset exists
    const assetCheck = await pool.request()
      .input('assetId', sql.UniqueIdentifier, assetId)
      .query('SELECT id FROM assets WHERE id = @assetId AND is_active = 1');

    if (assetCheck.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    // Check if reconciliation record exists, create if not
    const recordCheck = await pool.request()
      .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
      .input('assetId', sql.UniqueIdentifier, assetId)
      .query(`
        SELECT id FROM RECONCILIATION_RECORDS
        WHERE reconciliation_id = @reconciliationId AND asset_id = @assetId
      `);

    let recordId;
    if (recordCheck.recordset.length === 0) {
      // Create new record
      recordId = uuidv4();

      // Get asset snapshot
      // const assetSnapshot = await pool.request()
      //   .input('assetId', sql.UniqueIdentifier, assetId)
      //   .query(`
      //     SELECT
      //         a.*,
      //         p.name as product_name,
      //         CONCAT(u.first_name, ' ', u.last_name) as assigned_user_name,
      //         d.department_name as department,
      //         CONCAT(
      //             l.name,
      //             CASE
      //                 WHEN l.floor IS NOT NULL
      //                 THEN ' - Floor ' + CAST(l.floor AS VARCHAR(20))
      //                 ELSE ''
      //             END
      //         ) as location_name
      //     FROM assets a
      //     LEFT JOIN products p ON a.product_id = p.id
      //     LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
      //     LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
      //     LEFT JOIN LOCATIONS l ON a.location_id = l.id
      //     WHERE a.id = @assetId
      //   `);

      const assetSnapshot = await pool.request()
  .input('assetId', sql.UniqueIdentifier, assetId)
  .query(`
    SELECT
      a.*,
      p.name as product_name,
      CONCAT(u.first_name, ' ', u.last_name) as assigned_user_name,
      d.department_name as department,
      CONCAT(
    l.name,
    CASE
        WHEN l.floor IS NOT NULL
             AND LTRIM(RTRIM(CAST(l.floor AS VARCHAR(20)))) <> ''
        THEN ' - Floor ' + CAST(l.floor AS VARCHAR(20))
        ELSE ''
    END
) AS location_name
    FROM assets a
    LEFT JOIN products p ON a.product_id = p.id
    LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
    LEFT JOIN DEPARTMENT_MASTER d
      ON u.department_id = d.department_id
    LEFT JOIN LOCATIONS l
      ON a.location_id = l.id
    WHERE a.id = @assetId
  `);

      const asset = assetSnapshot.recordset[0];
      const systemSnapshot = JSON.stringify({
  asset_tag: asset.asset_tag,
  serial_number: asset.serial_number,
  status: asset.status,
  assigned_to: asset.assigned_to,
  assigned_user_name: asset.assigned_user_name,
  department: asset.department,
  location_name: asset.location_name,
  condition_status: asset.condition_status,
  product_name: asset.product_name,
  snapshot_time: new Date().toISOString()
});

console.log("ASSET SNAPSHOT:", asset);
console.log("SYSTEM SNAPSHOT:", systemSnapshot);
      await pool.request()
        .input('id', sql.UniqueIdentifier, recordId)
        .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
        .input('assetId', sql.UniqueIdentifier, assetId)
        .input('systemSnapshot', sql.NVarChar(sql.MAX), systemSnapshot)
        .query(`
          INSERT INTO RECONCILIATION_RECORDS (
            id, reconciliation_id, asset_id, system_snapshot
          )
          VALUES (@id, @reconciliationId, @assetId, @systemSnapshot)
        `);
    } else {
      recordId = recordCheck.recordset[0].id;
    }

    // Get the reconciliation record with system_snapshot
    const recordData = await pool.request()
      .input('id', sql.UniqueIdentifier, recordId)
      .query(`
        SELECT
          rr.*,
          a.asset_tag,
          a.serial_number,
          CONCAT(u.first_name, ' ', u.last_name) as assigned_user_name
        FROM RECONCILIATION_RECORDS rr
        LEFT JOIN assets a ON rr.asset_id = a.id
        LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
        WHERE rr.id = @id
      `);

    const record = recordData.recordset[0];
    const systemSnapshot = record.system_snapshot ? JSON.parse(record.system_snapshot) : {};
    console.log("SYSTEM SNAPSHOT FROM DB:", systemSnapshot);

    // Use transaction for atomic operations
    const transaction = new sql.Transaction(pool);

    try {
      await transaction.begin();

      // Update reconciliation record
      await transaction.request()
        .input('id', sql.UniqueIdentifier, recordId)
        .input('reconciliationStatus', sql.VarChar(50), reconciliation_status)
        .input('physicalLocation', sql.VarChar(255), physical_location || null)
        .input('physicalCondition', sql.VarChar(100), physical_condition || null)
        .input('physicalAssignedTo', sql.UniqueIdentifier, physical_assigned_to || null)
        .input('discrepancyNotes', sql.Text, discrepancy_notes || null)
        .input('reconciledBy', sql.UniqueIdentifier, userId)
        .query(`
          UPDATE RECONCILIATION_RECORDS
          SET
            reconciliation_status = @reconciliationStatus,
            physical_location = @physicalLocation,
            physical_condition = @physicalCondition,
            physical_assigned_to = @physicalAssignedTo,
            discrepancy_notes = @discrepancyNotes,
            reconciled_by = @reconciledBy,
            reconciled_at = GETUTCDATE(),
            updated_at = GETUTCDATE()
          WHERE id = @id
        `);

      // Detect and insert discrepancies
      // Fetch physical assigned user name if provided
      let physicalAssignedToName = null;
      if (physical_assigned_to) {
        const physicalUserResult = await transaction.request()
          .input('userId', sql.UniqueIdentifier, physical_assigned_to)
          .query(`
            SELECT CONCAT(first_name, ' ', last_name) as full_name
            FROM USER_MASTER
            WHERE user_id = @userId
          `);

        if (physicalUserResult.recordset.length > 0) {
          physicalAssignedToName = physicalUserResult.recordset[0].full_name;
        }
      }

      // const physicalValues = {
      //   physical_location,
      //   physical_condition,
      //   physical_assigned_to,
      //   physical_assigned_to_name: physicalAssignedToName,
      //   physical_serial_number,
      //   physical_status
      // };

      // const physicalValues = {
      //   physical_location,
      //   physical_condition,
      //   physical_assigned_to,
      //   physical_assigned_to_name: physicalAssignedToName,
      //   physical_serial_number,
      //   physical_status,
      //   physical_department
      // };

      const physicalValues = {
        physical_location,
        physical_condition,
        physical_assigned_to,
        physical_assigned_to_name: physicalAssignedToName,
        physical_serial_number,
        physical_status,
        physical_department
      };

      const assetData = {
        assigned_user_name: record.assigned_user_name
      };

      const detectedDiscrepancies = detectDiscrepancies(systemSnapshot, physicalValues, assetData);

      if (detectedDiscrepancies.length > 0) {
        await insertDiscrepancies(transaction, recordId, detectedDiscrepancies, userId);
      }

      // Update reconciliation process statistics
      await transaction.request()
        .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
        .query(`
          UPDATE RECONCILIATION_PROCESSES
          SET
            reconciled_assets = (
              SELECT COUNT(*)
              FROM RECONCILIATION_RECORDS
              WHERE reconciliation_id = @reconciliationId
                AND reconciliation_status != 'pending'
            ),
            discrepancy_count = (
              SELECT COUNT(*)
              FROM RECONCILIATION_RECORDS
              WHERE reconciliation_id = @reconciliationId
                AND reconciliation_status IN ('discrepancy', 'missing', 'damaged')
            )
          WHERE id = @reconciliationId
        `);

      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }

    // Fetch updated record with discrepancies
    const updatedRecord = await pool.request()
      .input('id', sql.UniqueIdentifier, recordId)
      .query(`
        SELECT
          rr.*,
          a.asset_tag,
          p.name as product_name,
          CONCAT(reconciler.first_name, ' ', reconciler.last_name) as reconciled_by_name,
          (SELECT COUNT(*) FROM RECONCILIATION_DISCREPANCIES WHERE reconciliation_record_id = rr.id) as discrepancy_count
        FROM RECONCILIATION_RECORDS rr
        LEFT JOIN assets a ON rr.asset_id = a.id
        LEFT JOIN products p ON a.product_id = p.id
        LEFT JOIN USER_MASTER reconciler ON rr.reconciled_by = reconciler.user_id
        WHERE rr.id = @id
      `);

    // Get discrepancies for this record
    const discrepanciesData = await pool.request()
      .input('recordId', sql.UniqueIdentifier, recordId)
      .query(`
        SELECT
          id, field_name, field_display_name, system_value, physical_value,
          discrepancy_type, severity, is_resolved
        FROM RECONCILIATION_DISCREPANCIES
        WHERE reconciliation_record_id = @recordId
        ORDER BY severity DESC, created_at ASC
      `);

    const responseData = {
      ...updatedRecord.recordset[0],
      discrepancies: discrepanciesData.recordset
    };

    sendSuccess(res, responseData, `Asset reconciled successfully${discrepanciesData.recordset.length > 0 ? ` with ${discrepanciesData.recordset.length} discrepancy(ies) detected` : ''}`);
  })
);

// ============================================================================
// ROUTE: POST /reconciliations/:id/assets/reconcile-bulk
// Bulk reconcile multiple assets with same status
// Access: Admin, SuperAdmin, Engineer
// ============================================================================
router.post('/reconcile-bulk',
  requireRole([USER_ROLES.ADMIN, USER_ROLES.SUPERADMIN, USER_ROLES.ENGINEER, USER_ROLES.COORDINATOR]),
  validateBody(bulkReconcileSchema),
  asyncHandler(async (req, res) => {
    const { id: reconciliationId } = req.params;
    const {
      asset_ids,
      reconciliation_status,
      physical_location,
      physical_condition,
      physical_assigned_to,
      physical_serial_number,
      physical_status,
      discrepancy_notes
    } = req.body;

    // Note: Bulk reconciliation does not perform individual discrepancy detection
    // as all assets receive the same status and notes
    const userId = req.user.id;

    const pool = await connectDB();

    // Verify reconciliation exists and is in progress
    const reconciliationCheck = await pool.request()
      .input('id', sql.UniqueIdentifier, reconciliationId)
      .query('SELECT id, status FROM RECONCILIATION_PROCESSES WHERE id = @id AND is_active = 1');

    if (reconciliationCheck.recordset.length === 0) {
      return sendNotFound(res, 'Reconciliation process not found');
    }

    const reconciliation = reconciliationCheck.recordset[0];
    if (reconciliation.status !== 'in_progress') {
      return sendError(res, 'Reconciliation must be in progress to reconcile assets', 400);
    }

    const transaction = pool.transaction();
    await transaction.begin();

    try {
      let reconciledCount = 0;

      for (const assetId of asset_ids) {
        // Check if record exists
        const recordCheck = await transaction.request()
          .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
          .input('assetId', sql.UniqueIdentifier, assetId)
          .query(`
            SELECT id FROM RECONCILIATION_RECORDS
            WHERE reconciliation_id = @reconciliationId AND asset_id = @assetId
          `);

        let recordId;
        if (recordCheck.recordset.length === 0) {
          // Create new record with snapshot
          recordId = uuidv4();

          const assetSnapshot = await transaction.request()
            .input('assetId', sql.UniqueIdentifier, assetId)
            .query(`
              SELECT a.*, p.name as product_name
              FROM assets a
              LEFT JOIN products p ON a.product_id = p.id
              WHERE a.id = @assetId AND a.is_active = 1
            `);

          if (assetSnapshot.recordset.length === 0) continue;

          const asset = assetSnapshot.recordset[0];
          const systemSnapshot = JSON.stringify({
            asset_tag: asset.asset_tag,
            status: asset.status,
            snapshot_time: new Date().toISOString()
          });

          await transaction.request()
            .input('id', sql.UniqueIdentifier, recordId)
            .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
            .input('assetId', sql.UniqueIdentifier, assetId)
            .input('systemSnapshot', sql.NVarChar(sql.MAX), systemSnapshot)
            .query(`
              INSERT INTO RECONCILIATION_RECORDS (
                id, reconciliation_id, asset_id, system_snapshot
              )
              VALUES (@id, @reconciliationId, @assetId, @systemSnapshot)
            `);
        } else {
          recordId = recordCheck.recordset[0].id;
        }

        // Update record
        await transaction.request()
          .input('id', sql.UniqueIdentifier, recordId)
          .input('reconciliationStatus', sql.VarChar(50), reconciliation_status)
          .input('physicalLocation', sql.VarChar(255), physical_location || null)
          .input('physicalCondition', sql.VarChar(100), physical_condition || null)
          .input('physicalAssignedTo', sql.UniqueIdentifier, physical_assigned_to || null)
          .input('discrepancyNotes', sql.Text, discrepancy_notes || null)
          .input('reconciledBy', sql.UniqueIdentifier, userId)
          .query(`
            UPDATE RECONCILIATION_RECORDS
            SET
              reconciliation_status = @reconciliationStatus,
              physical_location = @physicalLocation,
              physical_condition = @physicalCondition,
              physical_assigned_to = @physicalAssignedTo,
              discrepancy_notes = @discrepancyNotes,
              reconciled_by = @reconciledBy,
              reconciled_at = GETUTCDATE(),
              updated_at = GETUTCDATE()
            WHERE id = @id
          `);

        reconciledCount++;
      }

      // Update process statistics
      await transaction.request()
        .input('reconciliationId', sql.UniqueIdentifier, reconciliationId)
        .query(`
          UPDATE RECONCILIATION_PROCESSES
          SET
            reconciled_assets = (
              SELECT COUNT(*)
              FROM RECONCILIATION_RECORDS
              WHERE reconciliation_id = @reconciliationId
                AND reconciliation_status != 'pending'
            ),
            discrepancy_count = (
              SELECT COUNT(*)
              FROM RECONCILIATION_RECORDS
              WHERE reconciliation_id = @reconciliationId
                AND reconciliation_status IN ('discrepancy', 'missing', 'damaged')
            )
          WHERE id = @reconciliationId
        `);

      await transaction.commit();

      sendSuccess(res, {
        reconciled_count: reconciledCount,
        total_requested: asset_ids.length
      }, `Successfully reconciled ${reconciledCount} assets`);

    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  })
);

module.exports = router;
