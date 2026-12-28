const express = require('express');
const { v4: uuidv4 } = require('uuid');
const Joi = require('joi');
const multer = require('multer');

const { connectDB, sql } = require('../../config/database');
const { validateBody, validateParams, validateQuery, validatePagination, validateUUID } = require('../../middleware/validation');
const { requireDynamicPermission, requireRole } = require('../../middleware/permissions');
const { authenticateToken } = require('../../middleware/auth');
const { asyncHandler } = require('../../middleware/error-handler');
const { sendSuccess, sendCreated, sendError, sendNotFound, sendConflict } = require('../../utils/response');
const { getPaginationInfo } = require('../../utils/helpers');
const validators = require('../../utils/validators');
const { logAssetAssignmentChange } = require('../../controllers/assetMovementController');
const { generateAssetBulkTemplate, parseAssetBulkFile, generateLegacyAssetTemplate, parseLegacyAssetFile } = require('../../utils/excel-template');
const { generateUniqueTagNo, generateUniqueAssetTag } = require('../../utils/tag-generator');

const router = express.Router();
// Convert single or multiple query values into an array
const normalizeFilterValues = (value) => {
  if (value === undefined || value === null || value === '') {
    return [];
  }

  const values = Array.isArray(value) ? value : String(value).split(',');

  return values
    .map(value => String(value).trim())
    .filter(Boolean);
};

// Add a parameterized SQL IN condition
const addMultiSelectFilter = (
  whereClause,
  params,
  column,
  paramPrefix,
  value,
  sqlType
) => {
  const values = normalizeFilterValues(value);

  if (values.length === 0) {
    return whereClause;
  }

  const placeholders = values.map((item, index) => {
    const paramName = `${paramPrefix}${index}`;

    params.push({
      name: paramName,
      type: sqlType,
      value: item
    });

    return `@${paramName}`;
  });

  return `${whereClause} AND ${column} IN (${placeholders.join(', ')})`;
};
const upload = multer({ storage: multer.memoryStorage() });

// Import component routes
const componentRoutes = require('./components');
// Import label routes
const labelRoutes = require('./labels');

// Apply authentication to all asset routes
router.use(authenticateToken);

// Get the authenticated user details for asset activity history
const getAssetActivityUser = async (pool, req) => {
  const authUser = req.oauth?.user || req.user || {};
  const userId = authUser.user_id || authUser.id || null;

  const uuidPattern =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  if (!userId || !uuidPattern.test(String(userId))) {
    return {
      user_id: null,
      user_name: authUser.email || 'System',
      employee_id: null,
      user_role: authUser.role || 'Unknown'
    };
  }

  const result = await pool.request()
    .input('userId', sql.UniqueIdentifier, userId)
    .query(`
      SELECT
        user_id,
        first_name,
        last_name,
        employee_id,
        role
      FROM USER_MASTER
      WHERE user_id = @userId
    `);

  const user = result.recordset[0];

  return {
    user_id: userId,
    user_name: user
      ? `${user.first_name || ''} ${user.last_name || ''}`.trim()
      : authUser.email || 'Unknown User',
    employee_id: user?.employee_id || null,
    user_role: user?.role || authUser.role || 'Unknown'
  };
};

// Create a single activity history entry
const createAssetActivityEntry = (action, actor, changes = {}) => ({
  action,
  user_id: actor.user_id,
  user_name: actor.user_name,
  employee_id: actor.employee_id,
  user_role: actor.user_role,
  date: new Date().toISOString(),
  changes
});

// Append an activity entry to the asset's activity_history JSON array
const appendAssetActivityHistory = async (pool, assetId, activityEntry) => {
  await pool.request()
    .input('assetId', sql.UniqueIdentifier, assetId)
    .input('activityEntry', sql.NVarChar(sql.MAX), JSON.stringify(activityEntry))
    .query(`
      UPDATE assets
      SET activity_history =
        CASE
          WHEN ISJSON(activity_history) = 1
               AND LEFT(LTRIM(activity_history), 1) = '['
          THEN JSON_MODIFY(
            activity_history,
            'append $',
            JSON_QUERY(@activityEntry)
          )
          ELSE CONCAT('[', @activityEntry, ']')
        END
      WHERE id = @assetId;
    `);
};

// Mount component routes - MUST be before other /:id routes to avoid conflicts
router.use('/:id/components', componentRoutes);

// Mount label routes - MUST be before other /:id routes to avoid conflicts
router.use('/', labelRoutes);

// Helper function to find software product by name (fuzzy matching)
async function findSoftwareProductByName(pool, softwareName) {
  if (!softwareName) return null;

  const result = await pool.request()
    .input('productName', sql.VarChar(200), softwareName)
    .query(`
      SELECT TOP 1 p.id
      FROM products p
      INNER JOIN categories c ON p.category_id = c.id
      WHERE p.name LIKE '%' + @productName + '%'
      AND (c.name = 'Software' OR c.parent_category_id =
           (SELECT id FROM categories WHERE name = 'Software'))
      AND p.is_active = 1
      ORDER BY
        CASE WHEN LOWER(p.name) = LOWER(@productName) THEN 1 ELSE 2 END,
        p.created_at DESC
    `);

  return result.recordset.length > 0 ? result.recordset[0].id : null;
}

// Helper function to install software on an asset
async function installSoftware(pool, assetId, softwareProductId, softwareType, licenseKey, licenseType, activationDate, expirationDate, notes, licenseId = null) {
  try {
    await pool.request()
      .input('id', sql.UniqueIdentifier, uuidv4())
      .input('assetId', sql.UniqueIdentifier, assetId)
      .input('softwareProductId', sql.UniqueIdentifier, softwareProductId)
      .input('softwareType', sql.VarChar(50), softwareType || 'application')
      .input('licenseKey', sql.NVarChar(500), licenseKey || null)
      .input('licenseType', sql.VarChar(50), licenseType || 'oem')
      .input('activationDate', sql.Date, activationDate || null)
      .input('expirationDate', sql.Date, expirationDate || null)
      .input('notes', sql.Text, notes || null)
      .input('licenseId', sql.UniqueIdentifier, licenseId || null)
      .query(`
        INSERT INTO asset_software_installations (
          id, asset_id, software_product_id, software_type,
          license_key, license_type, activation_date, expiration_date,
          installation_method, notes, license_id,
          installation_date, created_at, updated_at
        ) VALUES (
          @id, @assetId, @softwareProductId, @softwareType,
          @licenseKey, @licenseType, @activationDate, @expirationDate,
          'bulk_upload', @notes, @licenseId,
          GETUTCDATE(), GETUTCDATE(), GETUTCDATE()
        )
      `);
  } catch (error) {
    console.error(`Error installing software ${softwareProductId} on asset ${assetId}:`, error.message);
    // Continue even if software installation fails
  }
}

// // GET /assets/:id/activity-history
// router.get(
//   '/:id/activity-history',
//   requireDynamicPermission(),
//   validateUUID('id'),
//   asyncHandler(async (req, res) => {
//     const { id } = req.params;
//     const pool = await connectDB();

//     const result = await pool.request()
//       .input('id', sql.UniqueIdentifier, id)
//       .query(`
//         SELECT
//           id,
//           asset_tag,
//           activity_history
//         FROM assets
//         WHERE id = @id
//       `);

//     if (result.recordset.length === 0) {
//       return sendNotFound(res, 'Asset not found');
//     }

//     let activities = [];

//     const history = result.recordset[0].activity_history;

//     if (history) {
//       try {
//         activities = JSON.parse(history);

//         if (!Array.isArray(activities)) {
//           activities = [];
//         }
//       } catch (error) {
//         console.error(
//           'Error parsing asset activity history:',
//           error
//         );
//       }
//     }

//     sendSuccess(
//       res,
//       activities,
//       'Asset activity history retrieved successfully'
//     );
//   })
// );


// GET /assets/:id/activity-history
router.get(
  '/:id/activity-history',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const pool = await connectDB();

    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        SELECT
          id,
          asset_tag,
          activity_history
        FROM assets
        WHERE id = @id
      `);

    if (result.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    let activities = [];
    const history = result.recordset[0].activity_history;

    if (history) {
      try {
        activities = JSON.parse(history);

        if (!Array.isArray(activities)) {
          activities = [];
        }
      } catch (error) {
        console.error('Error parsing asset activity history:', error);
      }
    }

    // Collect Location and Department IDs from activity history
    const locationIds = new Set();
    const departmentIds = new Set();

    const isUuid = value =>
      typeof value === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

    activities.forEach(activity => {
      Object.entries(activity.changes || {}).forEach(([field, values]) => {
        if (field === 'location_id') {
          [values?.old, values?.new].forEach(value => {
            if (isUuid(value)) locationIds.add(value);
          });
        }

        if (field === 'department_id') {
          [values?.old, values?.new].forEach(value => {
            if (isUuid(value)) departmentIds.add(value);
          });
        }
      });
    });

    // Lookup Location names
    const locationMap = new Map();

    if (locationIds.size > 0) {
      const request = pool.request();

      const placeholders = [...locationIds].map((value, index) => {
        request.input(`location${index}`, sql.UniqueIdentifier, value);
        return `@location${index}`;
      });

      const locationResult = await request.query(`
        SELECT id, name
        FROM locations
        WHERE id IN (${placeholders.join(', ')})
      `);

      locationResult.recordset.forEach(location => {
        locationMap.set(String(location.id).toLowerCase(), location.name);
      });
    }

    // Lookup Department names
    const departmentMap = new Map();

    if (departmentIds.size > 0) {
      const request = pool.request();

      const placeholders = [...departmentIds].map((value, index) => {
        request.input(`department${index}`, sql.UniqueIdentifier, value);
        return `@department${index}`;
      });

      const departmentResult = await request.query(`
        SELECT department_id, department_name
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

    // Replace UUIDs with readable names in the API response
    activities = activities.map(activity => {
      const changes = { ...(activity.changes || {}) };

      Object.entries(changes).forEach(([field, values]) => {
        if (!values || typeof values !== 'object') return;

        if (field === 'location_id') {
          changes[field] = {
            old: isUuid(values.old)
              ? locationMap.get(values.old.toLowerCase()) || values.old
              : values.old,
            new: isUuid(values.new)
              ? locationMap.get(values.new.toLowerCase()) || values.new
              : values.new
          };
        }

        if (field === 'department_id') {
          changes[field] = {
            old: isUuid(values.old)
              ? departmentMap.get(values.old.toLowerCase()) || values.old
              : values.old,
            new: isUuid(values.new)
              ? departmentMap.get(values.new.toLowerCase()) || values.new
              : values.new
          };
        }
      });

      return {
        ...activity,
        changes
      };
    });

    return sendSuccess(
      res,
      activities,
      'Asset activity history retrieved successfully'
    );
  })
);


// GET /assets - List all assets with pagination, search, and filtering
router.get('/',
  requireDynamicPermission(),
  validatePagination,
  asyncHandler(async (req, res) => {
    const { page, limit, offset, sortBy, sortOrder } = req.pagination;
    // const {
    //   search,
    //   status,
    //   condition_status,
    //   location_id,
    //   assigned_to,
    //   product_id,
    //   category_id,
    //   product_type_id,
    //   subcategory_id,
    //   oem_id,
    //   warranty_expiring,
    //   board_id,
    //   serial_number
    // } = req.query;
    const {
      search,
      status,
      condition_status,
      location_id,
      department_id,
      assigned_to,
      product_id,
      category_id,
      product_type_id,
      subcategory_id,
      oem_id,
      warranty_expiring,
      board_id,
      serial_number,
      employee_code,
        user_info // NEW
    } = req.query;

    const pool = await connectDB();


// TEMPORARY ASSET SEARCH DIAGNOSTIC
if (search) {
  const debugResult = await pool.request()
    .input('debugSearch', sql.NVarChar(255), '%26C18148%')
    .query(`
      SELECT
        DB_NAME() AS database_name,
        @@SERVERNAME AS server_name,
        a.id,
        a.asset_tag,
        a.serial_number,
        a.status,
        a.is_active,
        p.id AS matched_product_id,

        CASE
          WHEN a.serial_number LIKE @debugSearch
          THEN 1 ELSE 0
        END AS serial_match,

        CASE
          WHEN a.is_active = 1
          THEN 1 ELSE 0
        END AS active_match,

        CASE
          WHEN LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
               NOT IN ('in_use', 'disposed')
          THEN 1 ELSE 0
        END AS status_match

      FROM assets a
      LEFT JOIN products p
        ON a.product_id = p.id
      WHERE a.serial_number LIKE @debugSearch;
    `);

  console.log(
    '[ASSET SEARCH ROW DEBUG]',
    debugResult.recordset
  );
}




    // Build WHERE clause
    // Exclude standby assets from regular inventory (they have their own standby pool view)
    // let whereClause = 'a.is_active = 1 AND (a.is_standby_asset = 0 OR a.is_standby_asset IS NULL)';
    let whereClause = 'a.is_active = 1';
    const params = [];

    // if (search) {
    //   whereClause += ' AND (a.asset_tag LIKE @search OR a.serial_number LIKE @search OR p.name LIKE @search OR p.model LIKE @search OR a.notes LIKE @search)';
    //   params.push({ name: 'search', type: sql.VarChar(255), value: `%${search}%` });
    // }

    
// if (search) {
//   whereClause += `
//     AND (
//       a.serial_number LIKE @search
//       OR p.name LIKE @search
//       OR p.model LIKE @search
//       OR o.name LIKE @search
//       OR u.employee_id LIKE @search
//       OR u.first_name LIKE @search
//       OR u.last_name LIKE @search
//       OR (
//         COALESCE(u.first_name, '') + ' ' +
//         COALESCE(u.last_name, '')
//       ) LIKE @search
//       OR a.asset_tag LIKE @search
//       OR a.notes LIKE @search
//     )
//   `
//   params.push({
//     name: 'search',
//     type: sql.VarChar(255),
//     value: `%${search.trim()}%`
//   })
// }

    
// if (search && search.trim()) {
//   whereClause += `
//     AND (
//       -- Asset details
//       a.asset_tag LIKE @search
//       OR CAST(a.tag_no AS VARCHAR(100)) LIKE @search
//       OR a.serial_number LIKE @search
//       OR a.ip_address LIKE @search
//       OR a.hostname LIKE @search
//       OR a.status LIKE @search
//       OR a.condition_status LIKE @search
//       OR a.importance LIKE @search
//       OR a.asset_type LIKE @search
//       OR a.invoice_number LIKE @search
//       OR a.notes LIKE @search

//       -- Product details
//       OR p.name LIKE @search
//       OR p.model LIKE @search
//       OR c.name LIKE @search
//       OR subcat.name LIKE @search
//       OR pt.name LIKE @search
//       OR o.name LIKE @search
//       OR v.name LIKE @search

//       -- Employee details
//       OR u.employee_id LIKE @search
//       OR u.first_name LIKE @search
//       OR u.last_name LIKE @search
//       OR CONCAT(u.first_name, ' ', u.last_name) LIKE @search
//       OR u.email LIKE @search

//       -- Department details
//       OR dept.department_name LIKE @search

//       -- Location details
//       OR l.name LIKE @search
//       OR l.address LIKE @search
//       OR l.building LIKE @search
//       OR l.floor LIKE @search

//       -- Date and cost fields
//       OR CAST(a.purchase_cost AS VARCHAR(50)) LIKE @search
//       OR CONVERT(VARCHAR(10), a.purchase_date, 23) LIKE @search
//       OR CONVERT(VARCHAR(10), a.warranty_start_date, 23) LIKE @search
//       OR CONVERT(VARCHAR(10), a.warranty_end_date, 23) LIKE @search
//       OR CONVERT(VARCHAR(10), a.eol_date, 23) LIKE @search
//       OR CONVERT(VARCHAR(10), a.eos_date, 23) LIKE @search
//     )
//   `;

//   params.push({
//     name: 'search',
//     type: sql.VarChar(255),
//     value: `%${search.trim()}%`
//   });
// }


    
// const searchTerm = String(search || '').trim().replace(/\s+/g, ' ');

// if (searchTerm) {
//   const searchPattern = `%${searchTerm.toUpperCase()}%`;

//   // Also support searches without spaces or hyphens
//   const compactSearch = `%${searchTerm.replace(/[\s-]/g, '').toUpperCase()}%`;

//   whereClause += `
//     AND (
//       -- Asset information
//       UPPER(COALESCE(a.asset_tag, '')) LIKE @search
//       OR UPPER(COALESCE(CAST(a.tag_no AS VARCHAR(100)), '')) LIKE @search
//       OR UPPER(COALESCE(a.serial_number, '')) LIKE @search
//       OR UPPER(REPLACE(REPLACE(COALESCE(a.serial_number, ''), '-', ''), ' ', '')) LIKE @compactSearch
//       OR UPPER(COALESCE(a.ip_address, '')) LIKE @search
//       OR UPPER(COALESCE(a.hostname, '')) LIKE @search
//       OR UPPER(COALESCE(a.notes, '')) LIKE @search

//       -- Product information
//       OR UPPER(COALESCE(p.name, '')) LIKE @search
//       OR UPPER(COALESCE(p.model, '')) LIKE @search
//       OR UPPER(REPLACE(COALESCE(p.name, ''), ' ', '')) LIKE @compactSearch
//       OR UPPER(REPLACE(COALESCE(p.model, ''), ' ', '')) LIKE @compactSearch
//       OR UPPER(COALESCE(c.name, '')) LIKE @search
//       OR UPPER(COALESCE(subcat.name, '')) LIKE @search
//       OR UPPER(COALESCE(pt.name, '')) LIKE @search
//       OR UPPER(COALESCE(o.name, '')) LIKE @search
//       OR UPPER(COALESCE(v.name, '')) LIKE @search

//       -- Assigned employee information
//       OR UPPER(COALESCE(CONVERT(VARCHAR(50), u.employee_id), '')) LIKE @search
//       OR UPPER(COALESCE(u.first_name, '')) LIKE @search
//       OR UPPER(COALESCE(u.last_name, '')) LIKE @search
//       OR UPPER(CONCAT(COALESCE(u.first_name, ''), ' ', COALESCE(u.last_name, ''))) LIKE @search
//       OR UPPER(COALESCE(u.email, '')) LIKE @search

//       -- Department
//       OR UPPER(COALESCE(dept.department_name, '')) LIKE @search

//       -- Location
//       OR UPPER(COALESCE(l.name, '')) LIKE @search
//       OR UPPER(COALESCE(l.address, '')) LIKE @search
//       OR UPPER(COALESCE(l.building, '')) LIKE @search
//       OR UPPER(COALESCE(l.floor, '')) LIKE @search
//     )
//   `;

//   params.push(
//     {
//       name: 'search',
//       type: sql.NVarChar(255),
//       value: searchPattern
//     },
//     {
//       name: 'compactSearch',
//       type: sql.NVarChar(255),
//       value: compactSearch
//     }
//   );
// }



// Global asset search
const searchTerm = String(search || '')
  .trim()
  .replace(/\s+/g, ' ')
  .slice(0, 255);

if (searchTerm) {
  const searchPattern = `%${searchTerm.toUpperCase()}%`;

  // Remove spaces and hyphens to support flexible matching
  const compactTerm = searchTerm
    .replace(/[\s-]/g, '')
    .toUpperCase();

  const compactSearch = `%${compactTerm}%`;

  whereClause += `
    AND (
      -- Asset details
      UPPER(COALESCE(a.asset_tag, '')) LIKE @search
      OR UPPER(COALESCE(CAST(a.tag_no AS VARCHAR(100)), '')) LIKE @search
      OR UPPER(COALESCE(a.serial_number, '')) LIKE @search
      OR UPPER(
        REPLACE(REPLACE(COALESCE(a.serial_number, ''), '-', ''), ' ', '')
      ) LIKE @compactSearch
      OR UPPER(COALESCE(a.ip_address, '')) LIKE @search
      OR UPPER(COALESCE(a.hostname, '')) LIKE @search
      OR UPPER(COALESCE(CAST(a.notes AS NVARCHAR(MAX)), N'')) LIKE @search

      -- Product details
      OR UPPER(COALESCE(p.name, '')) LIKE @search
      OR UPPER(COALESCE(p.model, '')) LIKE @search
      OR UPPER(
        REPLACE(REPLACE(COALESCE(p.name, ''), ' ', ''), '-', '')
      ) LIKE @compactSearch
      OR UPPER(
        REPLACE(REPLACE(COALESCE(p.model, ''), ' ', ''), '-', '')
      ) LIKE @compactSearch
      OR UPPER(COALESCE(c.name, '')) LIKE @search
      OR UPPER(COALESCE(subcat.name, '')) LIKE @search
      OR UPPER(COALESCE(pt.name, '')) LIKE @search
      OR UPPER(COALESCE(o.name, '')) LIKE @search
      OR UPPER(COALESCE(v.name, '')) LIKE @search

      -- Assigned employee details
      OR UPPER(COALESCE(CONVERT(VARCHAR(50), u.employee_id), '')) LIKE @search
      OR UPPER(COALESCE(u.first_name, '')) LIKE @search
      OR UPPER(COALESCE(u.last_name, '')) LIKE @search
      OR UPPER(CONCAT(
        COALESCE(u.first_name, ''),
        ' ',
        COALESCE(u.last_name, '')
      )) LIKE @search
      OR UPPER(COALESCE(u.email, '')) LIKE @search

      -- Department
      OR UPPER(COALESCE(dept.department_name, '')) LIKE @search

      -- Location
      OR UPPER(COALESCE(l.name, '')) LIKE @search
      OR UPPER(COALESCE(CAST(l.address AS NVARCHAR(MAX)), N'')) LIKE @search
      OR UPPER(COALESCE(l.building, '')) LIKE @search
      OR UPPER(COALESCE(l.floor, '')) LIKE @search
    )
  `;

  params.push(
    {
      name: 'search',
      type: sql.NVarChar(255),
      value: searchPattern
    },
    {
      name: 'compactSearch',
      type: sql.NVarChar(255),
      value: compactSearch
    }
  );
}


//     if (status) {
//       whereClause += ' AND a.status = @status';
//       params.push({ name: 'status', type: sql.VarChar(20), value: status });
//     }

//     if (condition_status) {
//       whereClause += ' AND a.condition_status = @conditionStatus';
//       params.push({ name: 'conditionStatus', type: sql.VarChar(20), value: condition_status });
//     }



//     if (location_id) {
//   whereClause += `
//     AND a.location_id = @locationId
//   `;

//   params.push({
//     name: 'locationId',
//     type: sql.UniqueIdentifier,
//     value: location_id
//   });
// }


//     if (assigned_to) {
//   whereClause += `
//     AND COALESCE(
//       parent.assigned_to,
//       a.assigned_to
//     ) = @assignedTo
//   `;

//   params.push({
//     name: 'assignedTo',
//     type: sql.UniqueIdentifier,
//     value: assigned_to
//   });
// }

//     if (product_id) {
//       whereClause += ' AND a.product_id = @productId';
//       params.push({ name: 'productId', type: sql.UniqueIdentifier, value: product_id });
//     }

//     if (category_id) {
//       whereClause += ' AND p.category_id = @categoryId';
//       params.push({ name: 'categoryId', type: sql.UniqueIdentifier, value: category_id });
//     }

//     if (product_type_id) {
//       whereClause += ' AND p.type_id = @productTypeId';
//       params.push({ name: 'productTypeId', type: sql.UniqueIdentifier, value: product_type_id });
//     }

//     if (subcategory_id) {
//       whereClause += ' AND p.subcategory_id = @subcategoryId';
//       params.push({ name: 'subcategoryId', type: sql.UniqueIdentifier, value: subcategory_id });
//     }

//     if (oem_id) {
//       whereClause += ' AND p.oem_id = @oemId';
//       params.push({ name: 'oemId', type: sql.UniqueIdentifier, value: oem_id });
//     }

    // Status - Multi Select
    // whereClause = addMultiSelectFilter(
    //   whereClause, params,
    //   'a.status', 'status',
    //   status, sql.VarChar(20)
    // );
    
    // Status filter:
      // Default inventory excludes in_use and disposed.
      // If a status is explicitly selected, show only the selected statuses.
      const selectedStatuses = normalizeFilterValues(status);
      
      // if (selectedStatuses.length > 0) {
      //   whereClause = addMultiSelectFilter(
      //     whereClause,
      //     params,
      //     'a.status',
      //     'status',
      //     selectedStatuses,
      //     sql.VarChar(20)
      //   );
      // } else {
      //   whereClause += `
      //     AND LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
      //         NOT IN ('in_use', 'disposed')
      //   `;
      // }

    
      if (selectedStatuses.length > 0) {
        // Respect explicitly selected statuses
        whereClause = addMultiSelectFilter(
          whereClause,
          params,
          'a.status',
          'status',
          selectedStatuses,
          sql.VarChar(20)
        );
      } else if (searchTerm) {
        // During global search, include in_use assets,
        // but continue excluding disposed assets.
        whereClause += `
          AND LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
              <> 'disposed'
        `;
      } else {
        // Default inventory: exclude in_use and disposed
        whereClause += `
          AND LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
              NOT IN ('in_use', 'disposed')
        `;
      }

    
    // Condition Status - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'a.condition_status', 'conditionStatus',
      condition_status, sql.VarChar(20)
    );
    
    // Location - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'a.location_id', 'locationId',
      location_id, sql.UniqueIdentifier
    );
    
    // Department - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'a.department_id', 'departmentId',
      department_id, sql.UniqueIdentifier
    );
    
    // Assigned User - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'COALESCE(parent.assigned_to, a.assigned_to)', 'assignedTo',
      assigned_to, sql.UniqueIdentifier
    );
    
    // Product - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'a.product_id', 'productId',
      product_id, sql.UniqueIdentifier
    );
    
    // Category - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'p.category_id', 'categoryId',
      category_id, sql.UniqueIdentifier
    );
    
    // Product Type - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'p.type_id', 'productTypeId',
      product_type_id, sql.UniqueIdentifier
    );
    
    // Subcategory - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'p.subcategory_id', 'subcategoryId',
      subcategory_id, sql.UniqueIdentifier
    );
    
    // OEM - Multi Select
    whereClause = addMultiSelectFilter(
      whereClause, params,
      'p.oem_id', 'oemId',
      oem_id, sql.UniqueIdentifier
    );

    // Warranty expiring filter (within 30 days)
    if (warranty_expiring === 'true') {
      whereClause += ' AND a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE())';
    }

    // Board filter (via user's department)
    // if (board_id) {
    //   whereClause += ' AND bd.board_id = @boardId';
    //   params.push({ name: 'boardId', type: sql.UniqueIdentifier, value: board_id });
    // }

    // Board filter (via user's department)
// if (board_id) {
//   whereClause += `
//     AND EXISTS (
//       SELECT 1 
//       FROM BOARD_DEPARTMENTS bd 
//       WHERE bd.department_id = d.department_id 
//       AND bd.board_id = @boardId
//     )
//   `;

//   params.push({ name: 'boardId', type: sql.UniqueIdentifier, value: board_id });
// }

        // Board - Multi Select
const boardIds = normalizeFilterValues(board_id);

if (boardIds.length) {
  const boardPlaceholders = boardIds.map((id, index) => {
    const paramName = `boardId${index}`;

    params.push({
      name: paramName,
      type: sql.UniqueIdentifier,
      value: id
    });

    return `@${paramName}`;
  });

  whereClause += `
    AND EXISTS (
      SELECT 1
      FROM BOARD_DEPARTMENTS bd
      WHERE bd.department_id = dept.department_id
      AND bd.board_id IN (${boardPlaceholders.join(', ')})
    )
  `;
}

    // Serial number filter
    // if (serial_number) {
    //   whereClause += ' AND a.serial_number = @serialNumber';
    //   params.push({ name: 'serialNumber', type: sql.VarChar(255), value: serial_number });
    // }

    // Serial Number - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.serial_number', 'serialNumber',
  serial_number, sql.VarChar(255)
);

    // Employee code filter
    // if (req.query.employee_code) {
    //   whereClause += ' AND u.employee_id LIKE @employeeCode';
    //   params.push({ name: 'employeeCode', type: sql.VarChar(20), value: `%${req.query.employee_code}%` });
    // }

    // Employee Code - Multi Select
const employeeCodes = normalizeFilterValues(employee_code);

if (employeeCodes.length) {
  const employeeConditions = employeeCodes.map((code, index) => {
    const paramName = `employeeCode${index}`;

    params.push({
      name: paramName,
      type: sql.VarChar(50),
      value: `%${code}%`
    });

    return `u.employee_id LIKE @${paramName}`;
  });

  whereClause += ` AND (${employeeConditions.join(' OR ')})`;
}

    // User Info - Multi Select
whereClause = addMultiSelectFilter(
  whereClause,
  params,
  'a.user_info',
  'userInfo',
  user_info,
  sql.NVarChar(20)
);

    // Get total count
    const countRequest = pool.request();
    params.forEach(param => countRequest.input(param.name, param.type, param.value));

    // const countResult = await countRequest.query(`
    //   SELECT COUNT(*) as total
    //   FROM assets a
    //   INNER JOIN products p ON a.product_id = p.id
    //   LEFT JOIN categories c ON p.category_id = c.id
    //   LEFT JOIN product_types pt ON p.type_id = pt.id
    //   LEFT JOIN oems o ON p.oem_id = o.id
    //   LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
    //   LEFT JOIN DEPARTMENT_MASTER dept ON u.department_id = dept.department_id
    //   WHERE ${whereClause}
    // `);

    // const countResult = await countRequest.query(`
    //   SELECT COUNT(*) as total
    //   FROM assets a
    //   INNER JOIN products p ON a.product_id = p.id
    //   LEFT JOIN categories c ON p.category_id = c.id
    //   LEFT JOIN product_types pt ON p.type_id = pt.id
    //   LEFT JOIN oems o ON p.oem_id = o.id
    //   LEFT JOIN assets parent
    //   ON a.parent_asset_id = parent.id

    //   LEFT JOIN USER_MASTER u
    //   ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

    //   LEFT JOIN categories subcat
    //   ON p.subcategory_id = subcat.id
    
    // LEFT JOIN vendors v
    //   ON a.vendor_id = v.id
    
    // LEFT JOIN locations l
    //   ON a.location_id = l.id

    //  LEFT JOIN DEPARTMENT_MASTER dept
    // ON a.department_id = dept.department_id
    //   WHERE ${whereClause}
    // `);

    const countResult = await countRequest.query(`
  SELECT COUNT(*) as total
  FROM assets a
  INNER JOIN products p ON a.product_id = p.id
  LEFT JOIN categories c ON p.category_id = c.id
  LEFT JOIN product_types pt ON p.type_id = pt.id
  LEFT JOIN oems o ON p.oem_id = o.id

  LEFT JOIN categories subcat
    ON p.subcategory_id = subcat.id

  LEFT JOIN vendors v
    ON a.vendor_id = v.id

  LEFT JOIN locations l
    ON a.location_id = l.id

  LEFT JOIN assets parent
    ON a.parent_asset_id = parent.id

  LEFT JOIN USER_MASTER u
    ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

  LEFT JOIN DEPARTMENT_MASTER dept
    ON a.department_id = dept.department_id

  WHERE ${whereClause}
`);

    const total = countResult.recordset[0].total;
    console.log('[ASSET SEARCH WHERE]', whereClause);
console.log('[ASSET SEARCH TOTAL]', total);
    // Get paginated results
    const dataRequest = pool.request();
    params.forEach(param => dataRequest.input(param.name, param.type, param.value));
    dataRequest.input('offset', sql.Int, offset);
    dataRequest.input('limit', sql.Int, limit);

    const validSortFields = ['asset_tag', 'status', 'condition_status', 'purchase_date', 'warranty_end_date', 'created_at'];
    const safeSortBy = validSortFields.includes(sortBy) ? `a.${sortBy}` : 'a.created_at';
    const safeSortOrder = sortOrder === 'asc' ? 'ASC' : 'DESC';

    const dataQuery = `
SELECT
  a.id, a.asset_tag, a.tag_no, a.serial_number, a.ip_address,
a.hostname, a.status, a.condition_status, a.importance, a.purchase_date,
  a.warranty_start_date, a.warranty_end_date,
  a.purchase_cost, a.vendor_id as asset_vendor_id, a.invoice_number, a.notes, a.created_at, a.updated_at, a.created_by, a.updated_by,
  a.eol_date, a.eos_date,
  a.product_id, a.assigned_to,
  a.asset_type, a.parent_asset_id, a.installation_date, a.removal_date, a.user_info,
  p.name as product_name, p.model as product_model,
  c.id as category_id, c.name as category_name,
  pt.id as product_type_id, pt.name as product_type_name,
  subcat.id as subcategory_id, subcat.name as subcategory_name,
  o.id as oem_id, o.name as oem_name,
  v.id as vendor_id, v.name as vendor_name, v.code as vendor_code,
a.location_id as location_id,
a.department_id as department_id,
  u.first_name + ' ' + u.last_name as assigned_user_name,
  creator.first_name + ' ' + creator.last_name AS created_by_name,
editor.first_name + ' ' + editor.last_name AS updated_by_name,
  u.email as assigned_user_email,
  u.employee_id as assigned_employee_code,
  dept.department_name as department,
  l.name as location_name,
  l.address as location_address,
  l.building as location_building,
  l.floor as location_floor,
  (SELECT COUNT(*) FROM assets comp WHERE comp.parent_asset_id = a.id AND comp.is_active = 1 AND comp.removal_date IS NULL) as installed_component_count,
  CASE
    WHEN a.warranty_end_date IS NULL THEN 'No Warranty'
    WHEN a.warranty_end_date < GETUTCDATE() THEN 'Expired'
    WHEN a.warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE()) THEN 'Expiring Soon'
    ELSE 'Active'
  END as warranty_status
FROM assets a
INNER JOIN products p ON a.product_id = p.id
LEFT JOIN categories c ON p.category_id = c.id
LEFT JOIN product_types pt ON p.type_id = pt.id
LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
LEFT JOIN USER_MASTER creator ON a.created_by = creator.user_id
LEFT JOIN USER_MASTER editor ON a.updated_by = editor.user_id
LEFT JOIN oems o ON p.oem_id = o.id
LEFT JOIN vendors v ON a.vendor_id = v.id

-- Parent Asset
LEFT JOIN assets parent
ON a.parent_asset_id = parent.id

-- Assigned User
LEFT JOIN USER_MASTER u
ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

-- Department
LEFT JOIN DEPARTMENT_MASTER dept
    ON a.department_id = dept.department_id

-- Location
LEFT JOIN locations l
    ON a.location_id = l.id
WHERE ${whereClause}
ORDER BY ${safeSortBy} ${safeSortOrder}
OFFSET @offset ROWS
FETCH NEXT @limit ROWS ONLY
`;

params.forEach(p => {
  console.log(`${p.name} = ${p.value}`);
});

let finalQuery = dataQuery;

// replace dynamic params
params.forEach(p => {
  finalQuery = finalQuery.replace(
    new RegExp(`@${p.name}`, 'g'),
    typeof p.value === 'string' ? `'${p.value}'` : p.value
  );
});

// replace pagination
finalQuery = finalQuery.replace('@offset', offset);
finalQuery = finalQuery.replace('@limit', limit);

    const result = await dataRequest.query(`
      SELECT
        a.id, a.asset_tag, a.tag_no, a.serial_number, a.status, a.ip_address,
a.hostname, a.condition_status, a.importance, a.purchase_date,
        a.warranty_start_date, a.warranty_end_date,
        a.purchase_cost, a.vendor_id as asset_vendor_id, a.invoice_number, a.notes, a.created_at, a.updated_at,
        a.eol_date, a.eos_date,
        a.product_id, a.assigned_to,
        a.asset_type, a.parent_asset_id, a.installation_date, a.removal_date, a.user_info,
        p.name as product_name, p.model as product_model,
        c.id as category_id, c.name as category_name,
        pt.id as product_type_id, pt.name as product_type_name,
        subcat.id as subcategory_id, subcat.name as subcategory_name,
        o.id as oem_id, o.name as oem_name,
        v.id as vendor_id, v.name as vendor_name, v.code as vendor_code,
        a.location_id as location_id,
a.department_id as department_id,
        u.first_name + ' ' + u.last_name as assigned_user_name,
        u.email as assigned_user_email,
        u.employee_id as assigned_employee_code,
        dept.department_name as department,
        l.name as location_name,
        l.address as location_address,
        l.building as location_building,
        l.floor as location_floor,
        a.created_by,
        a.updated_by,
        creator.first_name + ' ' + creator.last_name AS created_by_name,
        editor.first_name + ' ' + editor.last_name AS updated_by_name,
        (SELECT COUNT(*) FROM assets comp WHERE comp.parent_asset_id = a.id AND comp.is_active = 1 AND comp.removal_date IS NULL) as installed_component_count,
        CASE
          WHEN a.warranty_end_date IS NULL THEN 'No Warranty'
          WHEN a.warranty_end_date < GETUTCDATE() THEN 'Expired'
          WHEN a.warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE()) THEN 'Expiring Soon'
          ELSE 'Active'
        END as warranty_status
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN product_types pt ON p.type_id = pt.id
      LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
      LEFT JOIN oems o ON p.oem_id = o.id
      LEFT JOIN vendors v ON a.vendor_id = v.id
      LEFT JOIN USER_MASTER creator
    ON a.created_by = creator.user_id
LEFT JOIN USER_MASTER editor
    ON a.updated_by = editor.user_id

-- Parent Asset
LEFT JOIN assets parent
ON a.parent_asset_id = parent.id

-- Assigned User
LEFT JOIN USER_MASTER u
ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

-- Department
LEFT JOIN DEPARTMENT_MASTER dept
    ON a.department_id = dept.department_id

-- Location
LEFT JOIN locations l
    ON a.location_id = l.id
      WHERE ${whereClause}
      ORDER BY ${safeSortBy} ${safeSortOrder}
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY
    `);


    const pagination = getPaginationInfo(page, limit, total);

    sendSuccess(res, {
      assets: result.recordset,
      pagination
    }, 'Assets retrieved successfully');
  })
);

// GET /assets/statistics - Get asset statistics for dashboard
router.get('/statistics',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const pool = await connectDB();

    // const result = await pool.request().query(`
    //   SELECT
    //     COUNT(*) as total_assets,
    //     SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) as available_assets,
    //     SUM(CASE WHEN status = 'assigned' THEN 1 ELSE 0 END) as assigned_assets,
    //     SUM(CASE WHEN status = 'in_use' THEN 1 ELSE 0 END) as in_use_assets,
    //     SUM(CASE WHEN status = 'under_repair' THEN 1 ELSE 0 END) as under_repair_assets,
    //     SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE()) THEN 1 ELSE 0 END) as warranty_expiring_soon,
    //     SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date < GETUTCDATE() THEN 1 ELSE 0 END) as warranty_expired,
    //     SUM(CASE WHEN eol_date IS NOT NULL AND eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eol_approaching,
    //     SUM(CASE WHEN eol_date IS NOT NULL AND eol_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eol_reached,
    //     SUM(CASE WHEN eos_date IS NOT NULL AND eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eos_approaching,
    //     SUM(CASE WHEN eos_date IS NOT NULL AND eos_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eos_reached,
    //     SUM(CASE WHEN created_at >= DATEADD(month, -1, GETUTCDATE()) THEN 1 ELSE 0 END) as added_this_month,
    //     AVG(CASE WHEN purchase_cost IS NOT NULL THEN purchase_cost ELSE 0 END) as average_cost,
    //     SUM(CASE WHEN purchase_cost IS NOT NULL THEN purchase_cost ELSE 0 END) as total_value,
    //     -- Count unique assets at risk (avoids double-counting assets with multiple risk factors)
    //     SUM(CASE WHEN
    //       status = 'under_repair' OR
    //       (warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE())) OR
    //       (warranty_end_date IS NOT NULL AND warranty_end_date < GETUTCDATE()) OR
    //       (eol_date IS NOT NULL AND eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE))) OR
    //       (eos_date IS NOT NULL AND eos_date < CAST(GETUTCDATE() AS DATE))
    //     THEN 1 ELSE 0 END) as assets_at_risk
    //   FROM assets
    //   WHERE is_active = 1
    // `);


       const result = await pool.request().query(`
      SELECT
        COUNT(
            CASE
              WHEN LOWER(LTRIM(RTRIM(COALESCE(status, ''))))
                   NOT IN ('in_use', 'disposed')
              THEN 1
            END
          ) as total_assets,
        SUM(CASE WHEN status = 'available' THEN 1 ELSE 0 END) as available_assets,
        SUM(CASE WHEN status = 'assigned' THEN 1 ELSE 0 END) as assigned_assets,
        SUM(CASE WHEN status = 'in_use' THEN 1 ELSE 0 END) as in_use_assets,
        SUM(CASE WHEN status = 'under_repair' THEN 1 ELSE 0 END) as under_repair_assets,
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE()) THEN 1 ELSE 0 END) as warranty_expiring_soon,
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date < GETUTCDATE() THEN 1 ELSE 0 END) as warranty_expired,
        SUM(CASE WHEN eol_date IS NOT NULL AND eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eol_approaching,
        SUM(CASE WHEN eol_date IS NOT NULL AND eol_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eol_reached,
        SUM(CASE WHEN eos_date IS NOT NULL AND eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eos_approaching,
        SUM(CASE WHEN eos_date IS NOT NULL AND eos_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eos_reached,
        SUM(CASE WHEN created_at >= DATEADD(month, -1, GETUTCDATE()) THEN 1 ELSE 0 END) as added_this_month,
        AVG(CASE WHEN purchase_cost IS NOT NULL THEN purchase_cost ELSE 0 END) as average_cost,
        SUM(CASE WHEN purchase_cost IS NOT NULL THEN purchase_cost ELSE 0 END) as total_value,
        -- Count unique assets at risk (avoids double-counting assets with multiple risk factors)
        SUM(CASE WHEN
          status = 'under_repair' OR
          (warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE())) OR
          (warranty_end_date IS NOT NULL AND warranty_end_date < GETUTCDATE()) OR
          (eol_date IS NOT NULL AND eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE))) OR
          (eos_date IS NOT NULL AND eos_date < CAST(GETUTCDATE() AS DATE))
        THEN 1 ELSE 0 END) as assets_at_risk
      FROM assets
      WHERE is_active = 1
    `);

    // // Get location distribution (assets inherit location from assigned users)
    // const locationResult = await pool.request().query(`
    //   SELECT
    //     l.id, l.name as location_name, l.building, l.floor,
    //     COUNT(a.id) as asset_count
    //   FROM locations l
    //   LEFT JOIN USER_MASTER u ON l.id = u.location_id AND u.is_active = 1
    //   LEFT JOIN assets a ON u.user_id = a.assigned_to AND a.is_active = 1
    //   WHERE l.is_active = 1
    //   GROUP BY l.id, l.name, l.building, l.floor
    //   ORDER BY asset_count DESC
    // `);

    // Get location distribution based on asset's own location
// const locationResult = await pool.request().query(`
//   SELECT
//     l.id,
//     l.name as location_name,
//     l.building,
//     l.floor,
//     COUNT(a.id) as asset_count
//   FROM locations l
//   LEFT JOIN assets a
//     ON l.id = a.location_id
//     AND a.is_active = 1
//   WHERE l.is_active = 1
//   GROUP BY l.id, l.name, l.building, l.floor
//   ORDER BY asset_count DESC
// `);

    // Get location distribution - Include ALL active assets
// Assets without a valid location appear under Unspecified Location

const locationResult = await pool.request().query(`
    SELECT
        l.id,
        COALESCE(
    NULLIF(LTRIM(RTRIM(l.name)), ''),
    'Unspecified Location'
) AS location_name,

COALESCE(
    NULLIF(LTRIM(RTRIM(l.building)), ''),
    'Unspecified Building'
) AS building,

COALESCE(
    NULLIF(LTRIM(RTRIM(CONVERT(VARCHAR(50), l.floor))), ''),
    'No Floor Info'
) AS floor,
        COUNT(a.id) AS asset_count

    FROM assets a

    LEFT JOIN locations l
        ON a.location_id = l.id
        AND l.is_active = 1

    WHERE a.is_active = 1

    GROUP BY
        l.id,
        l.name,
        l.building,
        l.floor

    ORDER BY asset_count DESC
`);

    // Get category distribution
    const categoryResult = await pool.request().query(`
      SELECT
        c.id, c.name as category_name,
        COUNT(a.id) as asset_count
      FROM categories c
      LEFT JOIN products p ON c.id = p.category_id
      LEFT JOIN assets a ON p.id = a.product_id AND a.is_active = 1
      WHERE c.is_active = 1
      GROUP BY c.id, c.name
      ORDER BY asset_count DESC
    `);

    const overview = result.recordset[0];

    // Get software license expiration alerts (based on license pool expiration dates)
    const licenseResult = await pool.request().query(`
      SELECT
        SUM(CASE WHEN sl.expiration_date IS NOT NULL AND sl.expiration_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(day, 30, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as licenses_expiring_soon,
        SUM(CASE WHEN sl.expiration_date IS NOT NULL AND sl.expiration_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as licenses_expired
      FROM asset_software_installations asi
      LEFT JOIN SOFTWARE_LICENSES sl ON asi.license_id = sl.id
      WHERE asi.is_active = 1
    `);

    const licenseStats = licenseResult.recordset[0];

    sendSuccess(res, {
      // Main statistics
      totalAssets: overview.total_assets,
      activeAssets: overview.available_assets + overview.assigned_assets + overview.in_use_assets,
      assetsAtRisk: overview.assets_at_risk,
      addedThisMonth: overview.added_this_month,

      // Additional overview data
      availableAssets: overview.available_assets,
      assignedAssets: overview.assigned_assets,
      inUseAssets: overview.in_use_assets,
      underRepairAssets: overview.under_repair_assets,
      warrantyExpiringSoon: overview.warranty_expiring_soon,
      warrantyExpired: overview.warranty_expired,
      eolApproaching: overview.eol_approaching,
      eolReached: overview.eol_reached,
      eosApproaching: overview.eos_approaching,
      eosReached: overview.eos_reached,
      licensesExpiringSoon: licenseStats.licenses_expiring_soon || 0,
      licensesExpired: licenseStats.licenses_expired || 0,
      averageCost: overview.average_cost,
      totalValue: overview.total_value,

      // Distributions
      locationDistribution: locationResult.recordset,
      categoryDistribution: categoryResult.recordset,

      // Status distribution for charts
      statusDistribution: [
        { status: 'available', count: overview.available_assets },
        { status: 'assigned', count: overview.assigned_assets },
        { status: 'in_use', count: overview.in_use_assets },
        { status: 'under_repair', count: overview.under_repair_assets }
      ].filter(item => item.count > 0),

      // Critical alerts
      criticalAlerts: [
        ...(overview.warranty_expiring_soon > 0 ? [{
          type: 'warranty_expiring',
          message: `${overview.warranty_expiring_soon} assets have warranty expiring within 30 days`,
          count: overview.warranty_expiring_soon,
          severity: 'warning'
        }] : []),
        ...(overview.warranty_expired > 0 ? [{
          type: 'warranty_expired',
          message: `${overview.warranty_expired} assets have expired warranty`,
          count: overview.warranty_expired,
          severity: 'error'
        }] : []),
        ...(overview.eol_approaching > 0 ? [{
          type: 'eol_approaching',
          message: `${overview.eol_approaching} assets approaching End of Life (within 6 months)`,
          count: overview.eol_approaching,
          severity: 'warning'
        }] : []),
        ...(overview.eol_reached > 0 ? [{
          type: 'eol_reached',
          message: `${overview.eol_reached} assets have reached End of Life`,
          count: overview.eol_reached,
          severity: 'error'
        }] : []),
        ...(overview.eos_approaching > 0 ? [{
          type: 'eos_approaching',
          message: `${overview.eos_approaching} assets approaching End of Support (within 3 months)`,
          count: overview.eos_approaching,
          severity: 'warning'
        }] : []),
        ...(overview.eos_reached > 0 ? [{
          type: 'eos_reached',
          message: `${overview.eos_reached} assets have reached End of Support`,
          count: overview.eos_reached,
          severity: 'error'
        }] : []),
        ...((licenseStats.licenses_expiring_soon || 0) > 0 ? [{
          type: 'licenses_expiring',
          message: `${licenseStats.licenses_expiring_soon} software licenses expiring within 30 days`,
          count: licenseStats.licenses_expiring_soon,
          severity: 'warning'
        }] : []),
        ...((licenseStats.licenses_expired || 0) > 0 ? [{
          type: 'licenses_expired',
          message: `${licenseStats.licenses_expired} software licenses have expired`,
          count: licenseStats.licenses_expired,
          severity: 'error'
        }] : []),
        ...(overview.under_repair_assets > 0 ? [{
          type: 'under_repair',
          message: `${overview.under_repair_assets} assets are currently under repair`,
          count: overview.under_repair_assets,
          severity: 'warning'
        }] : [])
      ]
    }, 'Asset statistics retrieved successfully');
  })
);

// GET /assets/my-assets - Get assets assigned to the current user (includes components of parent assets)
router.get('/my-assets',
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const pool = await connectDB();

    const result = await pool.request()
      .input('userId', sql.UniqueIdentifier, userId)
      .query(`
        -- Get directly assigned assets (standalone and parent)
        SELECT
          a.id,
          a.asset_tag,
          a.serial_number,
          a.status,
          a.condition_status,
          a.asset_type,
          a.parent_asset_id,
          NULL as parent_asset_tag,
          p.id as product_id,
          p.name as product_name,
          p.name as asset_product_name,
          p.model as product_model,
          o.id as oem_id,
          o.name as oem_name,
          c.id as category_id,
          c.name as category_name,
          pt.id as product_type_id,
          pt.name as product_type_name,
          subcat.id as subcategory_id,
          subcat.name as subcategory_name,
          0 as is_component
        FROM assets a
        LEFT JOIN products p ON a.product_id = p.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_types pt ON p.type_id = pt.id
        LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
        WHERE a.assigned_to = @userId
          AND a.is_active = 1
          AND (
            LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
              IN ('assigned', 'in_use', 'standby')
            OR ISNULL(a.is_standby_asset, 0) = 1
          )
          AND (a.asset_type IS NULL OR a.asset_type IN ('standalone', 'parent'))

        UNION ALL

        -- Get components of assigned parent assets
        SELECT
          comp.id,
          comp.asset_tag,
          comp.serial_number,
          comp.status,
          comp.condition_status,
          comp.asset_type,
          comp.parent_asset_id,
          parent.asset_tag as parent_asset_tag,
          p.id as product_id,
          p.name as product_name,
          p.name as asset_product_name,
          p.model as product_model,
          o.id as oem_id,
          o.name as oem_name,
          c.id as category_id,
          c.name as category_name,
          pt.id as product_type_id,
          pt.name as product_type_name,
          subcat.id as subcategory_id,
          subcat.name as subcategory_name,
          1 as is_component
        FROM assets comp
        INNER JOIN assets parent ON comp.parent_asset_id = parent.id
        LEFT JOIN products p ON comp.product_id = p.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_types pt ON p.type_id = pt.id
        LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
        WHERE parent.assigned_to = @userId
          AND comp.is_active = 1
          AND comp.status <> 'retired'
          AND parent.status <> 'retired'
          AND comp.asset_type = 'component'

        ORDER BY is_component, product_name, asset_tag
      `);

    sendSuccess(res, {
      assets: result.recordset
    }, 'User assets retrieved successfully');
  })
);

// GET /assets/user/:userId/assets - Get assets for a specific user (for coordinators/engineers to raise requests on behalf)
router.get('/user/:userId/assets',
  requireRole(['coordinator', 'admin', 'superadmin', 'engineer']),
  asyncHandler(async (req, res) => {
    const { userId } = req.params;
    const pool = await connectDB();

    const result = await pool.request()
      .input('userId', sql.UniqueIdentifier, userId)
      .query(`
        -- Get directly assigned assets (standalone and parent)
        SELECT
          a.id,
          a.asset_tag,
          a.serial_number,
          a.status,
          a.condition_status,
          a.asset_type,
          a.parent_asset_id,
          NULL as parent_asset_tag,
          p.id as product_id,
          p.name as product_name,
          p.name as asset_product_name,
          p.model as product_model,
          o.id as oem_id,
          o.name as oem_name,
          c.id as category_id,
          c.name as category_name,
          pt.id as product_type_id,
          pt.name as product_type_name,
          subcat.id as subcategory_id,
          subcat.name as subcategory_name,
          0 as is_component
        FROM assets a
        LEFT JOIN products p ON a.product_id = p.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_types pt ON p.type_id = pt.id
        LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
        WHERE a.assigned_to = @userId
              AND a.is_active = 1
              AND (
                LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
                  IN ('assigned', 'in_use', 'standby')
                OR ISNULL(a.is_standby_asset, 0) = 1
              )
              AND (a.asset_type IS NULL OR a.asset_type IN ('standalone', 'parent'))

        UNION ALL

        -- Get components of assigned parent assets
        SELECT
          comp.id,
          comp.asset_tag,
          comp.serial_number,
          comp.status,
          comp.condition_status,
          comp.asset_type,
          comp.parent_asset_id,
          parent.asset_tag as parent_asset_tag,
          p.id as product_id,
          p.name as product_name,
          p.name as asset_product_name,
          p.model as product_model,
          o.id as oem_id,
          o.name as oem_name,
          c.id as category_id,
          c.name as category_name,
          pt.id as product_type_id,
          pt.name as product_type_name,
          subcat.id as subcategory_id,
          subcat.name as subcategory_name,
          1 as is_component
        FROM assets comp
        INNER JOIN assets parent ON comp.parent_asset_id = parent.id
        LEFT JOIN products p ON comp.product_id = p.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN product_types pt ON p.type_id = pt.id
        LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
        WHERE parent.assigned_to = @userId
          AND comp.is_active = 1
          AND comp.status <> 'retired'
          AND parent.status <> 'retired'
          AND comp.asset_type = 'component'

        ORDER BY is_component, product_name, asset_tag
      `);

    sendSuccess(res, {
      assets: result.recordset
    }, 'User assets retrieved successfully');
  })
);

// GET /assets/export - Export assets to Excel
router.get('/export',
  requireRole(['superadmin', 'admin', 'coordinator','it_head']),
  asyncHandler(async (req, res) => {
    // const {
    //   format = 'xlsx',
    //   search,
    //   status,
    //   condition_status,
    //   location_id,
    //   assigned_to,
    //   product_id,
    //   category_id,
    //   product_type_id,
    //   subcategory_id,
    //   oem_id,
    //   warranty_expiring
    // } = req.query;

    const {
  format = 'xlsx',
  search,
  status,
  condition_status,
  location_id,
  department_id,
  assigned_to,
  product_id,
  category_id,
  product_type_id,
  subcategory_id,
  oem_id,
  warranty_expiring,
  board_id,
  serial_number,
  employee_code,
      user_info
} = req.query;

    const pool = await connectDB();

    // Build WHERE clause for export (same as list query)
    // let whereClause = 'a.is_active = 1';
    // let whereClause = `a.is_active = 1 AND (a.is_standby_asset = 0 OR a.is_standby_asset IS NULL)`;
    let whereClause = 'a.is_active = 1';
    const params = [];

    // if (search) {
    //   whereClause += ' AND (a.asset_tag LIKE @search OR p.name LIKE @search OR p.model LIKE @search OR o.name LIKE @search OR a.notes LIKE @search)';
    //   params.push({ name: 'search', type: sql.VarChar(255), value: `%${search}%` });
    // }

    if (search) {
  whereClause += ` AND (
    a.asset_tag LIKE @search
    OR a.serial_number LIKE @search
    OR p.name LIKE @search
    OR p.model LIKE @search
    OR o.name LIKE @search
    OR a.notes LIKE @search
  )`;

  params.push({
    name: 'search',
    type: sql.VarChar(255),
    value: `%${search}%`
  });
}

//     if (status) {
//       whereClause += ' AND a.status = @status';
//       params.push({ name: 'status', type: sql.VarChar(20), value: status });
//     }

//     if (condition_status) {
//       whereClause += ' AND a.condition_status = @conditionStatus';
//       params.push({ name: 'conditionStatus', type: sql.VarChar(20), value: condition_status });
//     }

   

//     if (location_id) {
//   whereClause += `
//     AND a.location_id = @locationId
//   `;

//   params.push({
//     name: 'locationId',
//     type: sql.UniqueIdentifier,
//     value: location_id
//   });
// }


//     if (assigned_to) {
//   whereClause += `
//     AND COALESCE(
//       parent.assigned_to,
//       a.assigned_to
//     ) = @assignedTo
//   `;

//   params.push({
//     name: 'assignedTo',
//     type: sql.UniqueIdentifier,
//     value: assigned_to
//   });
// }

//     if (product_id) {
//       whereClause += ' AND a.product_id = @productId';
//       params.push({ name: 'productId', type: sql.UniqueIdentifier, value: product_id });
//     }

//     if (category_id) {
//       whereClause += ' AND p.category_id = @categoryId';
//       params.push({ name: 'categoryId', type: sql.UniqueIdentifier, value: category_id });
//     }

//     if (product_type_id) {
//       whereClause += ' AND p.type_id = @productTypeId';
//       params.push({ name: 'productTypeId', type: sql.UniqueIdentifier, value: product_type_id });
//     }

//     if (subcategory_id) {
//       whereClause += ' AND p.subcategory_id = @subcategoryId';
//       params.push({ name: 'subcategoryId', type: sql.UniqueIdentifier, value: subcategory_id });
//     }

//     if (oem_id) {
//       whereClause += ' AND p.oem_id = @oemId';
//       params.push({ name: 'oemId', type: sql.UniqueIdentifier, value: oem_id });
//     }

    // Status - Multi Select
// whereClause = addMultiSelectFilter(
//   whereClause, params,
//   'a.status', 'status',
//   status, sql.VarChar(20)
// );

    // Status filter for Excel export
const selectedStatuses = normalizeFilterValues(status);

if (selectedStatuses.length > 0) {
  whereClause = addMultiSelectFilter(
    whereClause,
    params,
    'a.status',
    'status',
    selectedStatuses,
    sql.VarChar(20)
  );
} else {
  whereClause += `
    AND LOWER(LTRIM(RTRIM(COALESCE(a.status, ''))))
        NOT IN ('in_use', 'disposed')
  `;
}

// Condition Status - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.condition_status', 'conditionStatus',
  condition_status, sql.VarChar(20)
);

// Location - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.location_id', 'locationId',
  location_id, sql.UniqueIdentifier
);

// Department - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.department_id', 'departmentId',
  department_id, sql.UniqueIdentifier
);

// Assigned User - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'COALESCE(parent.assigned_to, a.assigned_to)', 'assignedTo',
  assigned_to, sql.UniqueIdentifier
);

// Product - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.product_id', 'productId',
  product_id, sql.UniqueIdentifier
);

// Category - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'p.category_id', 'categoryId',
  category_id, sql.UniqueIdentifier
);

// Product Type - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'p.type_id', 'productTypeId',
  product_type_id, sql.UniqueIdentifier
);

// Subcategory - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'p.subcategory_id', 'subcategoryId',
  subcategory_id, sql.UniqueIdentifier
);

// OEM - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'p.oem_id', 'oemId',
  oem_id, sql.UniqueIdentifier
);

    // User Info - Multi Select
whereClause = addMultiSelectFilter(
  whereClause,
  params,
  'a.user_info',
  'userInfo',
  user_info,
  sql.NVarChar(20)
);

    // if (warranty_expiring === 'true') {
    //   whereClause += ' AND a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 30, GETUTCDATE())';
    // } else if (warranty_expiring === 'false') {
    //   whereClause += ' AND (a.warranty_end_date IS NULL OR a.warranty_end_date > DATEADD(day, 30, GETUTCDATE()))';
    // }

//     if (warranty_expiring === 'true') {
//   whereClause += ' AND a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 30, GETUTCDATE())';
// }

    if (warranty_expiring === 'true') {
  whereClause += `
    AND a.warranty_end_date IS NOT NULL
    AND a.warranty_end_date BETWEEN GETUTCDATE()
    AND DATEADD(day, 30, GETUTCDATE())
  `;
}

    // Board filter
      // if (req.query.board_id) {
      //   whereClause += `
      //     AND EXISTS (
      //       SELECT 1 
      //       FROM BOARD_DEPARTMENTS bd 
      //       WHERE bd.department_id = d.department_id 
      //       AND bd.board_id = @boardId
      //     )
      //   `;
      //   params.push({ name: 'boardId', type: sql.UniqueIdentifier, value: req.query.board_id });
      // }

    // Board - Multi Select
const boardIds = normalizeFilterValues(board_id);

if (boardIds.length) {
  const boardPlaceholders = boardIds.map((id, index) => {
    const paramName = `boardId${index}`;

    params.push({
      name: paramName,
      type: sql.UniqueIdentifier,
      value: id
    });

    return `@${paramName}`;
  });

  whereClause += `
    AND EXISTS (
      SELECT 1
      FROM BOARD_DEPARTMENTS bd
      WHERE bd.department_id = d.department_id
      AND bd.board_id IN (${boardPlaceholders.join(', ')})
    )
  `;
}

    // Serial number filter
    // if (req.query.serial_number) {
    //   whereClause += ' AND a.serial_number = @serialNumber';
    //   params.push({ name: 'serialNumber', type: sql.VarChar(255), value: req.query.serial_number });
    // }

    // Serial Number - Multi Select
whereClause = addMultiSelectFilter(
  whereClause, params,
  'a.serial_number', 'serialNumber',
  serial_number, sql.VarChar(255)
);

    // Employee code filter
    // if (req.query.employee_code) {
    //   whereClause += ' AND u.employee_id LIKE @employeeCode';
    //   params.push({ name: 'employeeCode', type: sql.VarChar(20), value: `%${req.query.employee_code}%` });
    // }


    // Employee Code - Multi Select
const employeeCodes = normalizeFilterValues(employee_code);

if (employeeCodes.length) {
  const employeeConditions = employeeCodes.map((code, index) => {
    const paramName = `employeeCode${index}`;

    params.push({
      name: paramName,
      type: sql.VarChar(50),
      value: `%${code}%`
    });

    return `u.employee_id LIKE @${paramName}`;
  });

  whereClause += ` AND (${employeeConditions.join(' OR ')})`;
}

    // Get all assets for export (no pagination)
    const dataRequest = pool.request();
    params.forEach(param => dataRequest.input(param.name, param.type, param.value));



let exportQuery = `
SELECT
  a.id, a.asset_tag, a.tag_no, a.serial_number, a.ip_address,
a.hostname, a.status, a.condition_status, a.user_info,
  a.purchase_date, a.warranty_end_date, a.purchase_cost, a.notes, a.created_at, a.updated_at,
  a.asset_type, a.parent_asset_id, a.installation_date, a.removal_date, a.installation_notes,
  p.name as product_name, p.model as product_model,
  l.name as location_name, l.building as location_building, l.floor as location_floor, l.address as location_address,
  u.first_name + ' ' + u.last_name as assigned_user_name, u.email as assigned_user_email,
  d.department_name as department_name,u.employee_id,
  c.name as category_name,
  o.name as oem_name,
  parent.asset_tag as parent_asset_tag,
  (SELECT COUNT(*) FROM assets comp WHERE comp.parent_asset_id = a.id AND comp.is_active = 1 AND comp.removal_date IS NULL) as component_count
FROM assets a
INNER JOIN products p ON a.product_id = p.id
LEFT JOIN categories c ON p.category_id = c.id
LEFT JOIN oems o ON p.oem_id = o.id
LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
  LEFT JOIN locations l
    ON a.location_id = l.id
    LEFT JOIN DEPARTMENT_MASTER d
    ON a.department_id = d.department_id
LEFT JOIN assets parent ON a.parent_asset_id = parent.id
WHERE ${whereClause}
ORDER BY a.created_at DESC
`;



let finalExportQuery = exportQuery;

params.forEach(p => {
  finalExportQuery = finalExportQuery.replace(
    new RegExp(`@${p.name}`, "g"),
    typeof p.value === "string"
      ? `'${p.value}'`
      : p.value
  );
});

    const result = await dataRequest.query(`
      SELECT
        a.id, a.asset_tag, a.tag_no, a.serial_number, a.ip_address, a.hostname,a.status, a.user_info, a.condition_status,
        a.purchase_date, a.warranty_end_date, a.purchase_cost, a.notes, a.created_at, a.updated_at,
        a.asset_type, a.parent_asset_id, a.installation_date, a.removal_date, a.installation_notes,
        p.name as product_name, p.model as product_model,
        l.name as location_name, l.building as location_building, l.floor as location_floor, l.address as location_address,
        u.first_name + ' ' + u.last_name as assigned_user_name, u.email as assigned_user_email,
        d.department_name as department_name,u.employee_id,
        c.name as category_name,
        subcat.name as subcategory_name,
        o.name as oem_name,
        parent.asset_tag as parent_asset_tag,
        (SELECT COUNT(*) FROM assets comp WHERE comp.parent_asset_id = a.id AND comp.is_active = 1 AND comp.removal_date IS NULL) as component_count
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN categories subcat ON p.subcategory_id = subcat.id
      LEFT JOIN oems o ON p.oem_id = o.id
      
LEFT JOIN vendors v ON a.vendor_id = v.id

-- Parent Asset
LEFT JOIN assets parent
ON a.parent_asset_id = parent.id

-- Assigned User
LEFT JOIN USER_MASTER u
ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

-- Department
LEFT JOIN DEPARTMENT_MASTER d
    ON a.department_id = d.department_id

-- Location
LEFT JOIN locations l
    ON a.location_id = l.id
      WHERE ${whereClause}
      ORDER BY a.created_at DESC
    `);

    const assets = result.recordset;
    
    if (format === 'xlsx') {
      const XLSX = require('xlsx');

      // Transform data for Excel export
      const excelData = assets.map(asset => ({
        'Asset Tag': asset.asset_tag,
        'Tag No': asset.tag_no || '',
        'Serial Number': asset.serial_number || '',
        'IP Address': asset.ip_address || '',
        'Hostname': asset.hostname || '',
        'Product Name': asset.product_name,
        'Product Model': asset.product_model || '',
        'OEM': asset.oem_name || '',
        'Category': asset.category_name || '',
        'Subcategory': asset.subcategory_name || '',
        'Asset Type': asset.asset_type || 'standalone',
        'Parent Asset Tag': asset.parent_asset_tag || '',
        'Component Count': asset.component_count || 0,
        'Installation Date': asset.installation_date ? new Date(asset.installation_date).toLocaleDateString() : '',
        'Removal Date': asset.removal_date ? new Date(asset.removal_date).toLocaleDateString() : '',
        'Installation Notes': asset.installation_notes || '',
        'Department': asset.department_name || '',
        'Location': asset.location_name || '',
        'Building': asset.location_building || '',
        'Floor': asset.location_floor || '',
        'Room No./Address': asset.location_address || '',
        'Assigned User': asset.assigned_user_name || '',
        'Employee ID': asset.employee_id || '',
        'User Info': asset.user_info || '', // NEW
        'User Email': asset.assigned_user_email || '',
        'Status': asset.status,
        'Condition': asset.condition_status,
        'Purchase Date': asset.purchase_date ? new Date(asset.purchase_date).toLocaleDateString() : '',
        'Warranty End Date': asset.warranty_end_date ? new Date(asset.warranty_end_date).toLocaleDateString() : '',
        'Purchase Cost': asset.purchase_cost || '',
        'Notes': asset.notes || '',
        'Created At': new Date(asset.created_at).toLocaleDateString(),
        'Updated At': new Date(asset.updated_at).toLocaleDateString()
      }));

      const worksheet = XLSX.utils.json_to_sheet(excelData);
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Assets');

      const fileName = `assets_export_${new Date().toISOString().split('T')[0]}.xlsx`;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);

      const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
      res.send(buffer);
    } else {
      // Return JSON format for other cases
      sendSuccess(res, {
        assets,
        count: assets.length,
        exportedAt: new Date().toISOString()
      }, 'Assets exported successfully');
    }
  })
);

// GET /assets/deleted - Get soft deleted assets
router.get('/deleted',
  authenticateToken,
  asyncHandler(async (req, res) => {
    console.log('Deleted assets route hit');
    console.log('User:', req.user);
    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'updated_at',
      order = 'desc'
    } = req.query;

    const offset = (page - 1) * limit;
    const pool = await connectDB();

    // Build WHERE clause
    let whereClause = 'a.is_active = 0';
    const params = [];

    if (search) {
      whereClause += ' AND (a.asset_tag LIKE @search OR p.name LIKE @search OR p.model LIKE @search)';
      params.push({ name: 'search', type: sql.VarChar(255), value: `%${search}%` });
    }

    // Get total count for pagination
    const countRequest = pool.request();
    params.forEach(param => countRequest.input(param.name, param.type, param.value));

    // const countResult = await countRequest.query(`
    //   SELECT COUNT(*) as total
    //   FROM assets a
    //   INNER JOIN products p ON a.product_id = p.id
    //   WHERE ${whereClause}
    // `);


    const countResult = await countRequest.query(`
      SELECT COUNT(*) as total
      FROM assets a
      LEFT JOIN assets parent
      ON a.parent_asset_id = parent.id

      LEFT JOIN USER_MASTER u
      ON COALESCE(parent.assigned_to, a.assigned_to) = u.user_id

      LEFT JOIN DEPARTMENT_MASTER dept
      ON COALESCE(
          parent.department_id,
          a.department_id,
          u.department_id
      ) = dept.department_id
      WHERE ${whereClause}
    `);

    const total = countResult.recordset[0].total;

    // Get paginated results
    const dataRequest = pool.request();
    params.forEach(param => dataRequest.input(param.name, param.type, param.value));
    dataRequest.input('offset', sql.Int, offset);
    dataRequest.input('limit', sql.Int, parseInt(limit));

    const result = await dataRequest.query(`
      SELECT
        a.id, a.asset_tag, a.status, a.condition_status, a.purchase_date, a.warranty_end_date,
        a.purchase_cost, a.notes, a.created_at, a.updated_at,
        a.product_id, p.name as product_name, p.model as product_model, p.description as product_description,
        p.specifications, p.warranty_period,
        a.location_id, a.department_id, l.name as location_name, l.address as location_address, d.name as department_name,
        a.assigned_to, u.first_name + ' ' + u.last_name as assigned_user_name,
        u.email as assigned_user_email, u.employee_id,
        c.id as category_id, c.name as category_name,
        sc.id as subcategory_id, sc.name as subcategory_name,
        o.id as oem_id, o.name as oem_name, o.contact_person as oem_contact
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN categories sc ON p.subcategory_id = sc.id
      LEFT JOIN oems o ON p.oem_id = o.id
      LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
      LEFT JOIN locations l ON a.location_id = l.id
      WHERE ${whereClause}
      ORDER BY a.${sort_by} ${order.toUpperCase()}
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY
    `);

    const assets = result.recordset.map(asset => {
      let specifications = null;
      try {
        specifications = asset.specifications ? JSON.parse(asset.specifications) : null;
      } catch (e) {
        console.warn(`Failed to parse specifications for asset ${asset.id}:`, e.message);
        specifications = asset.specifications; // Keep as string if parsing fails
      }

      return {
        ...asset,
        // Parse specifications JSON if available
        specifications,
        // Calculate warranty status
        warranty_status: asset.warranty_end_date ? (
          new Date(asset.warranty_end_date) < new Date() ? 'Expired' :
          new Date(asset.warranty_end_date) <= new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) ? 'Expiring Soon' : 'Active'
        ) : 'No Warranty',
        warranty_days_remaining: asset.warranty_end_date ?
          Math.ceil((new Date(asset.warranty_end_date) - new Date()) / (1000 * 60 * 60 * 24)) : null
      };
    });

    sendSuccess(res, {
      assets,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        pages: Math.ceil(total / limit)
      }
    }, 'Deleted assets retrieved successfully');
  })
);

// GET /assets/bulk-template - Generate Excel template for bulk asset upload
router.get('/bulk-template',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const { quantity, product_id } = req.query;

    if (!quantity || !product_id) {
      return sendError(res, 'quantity and product_id are required', 400);
    }

    const pool = await connectDB();

    // Fetch product details with category and OEM
    const productResult = await pool.request()
      .input('productId', sql.UniqueIdentifier, product_id)
      .query(`
        SELECT
          p.id, p.name, p.model,
          c.name as category_name,
          o.name as oem_name
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN oems o ON p.oem_id = o.id
        WHERE p.id = @productId
      `);

    if (productResult.recordset.length === 0) {
      return sendNotFound(res, 'Product not found');
    }

    const product = productResult.recordset[0];

    // Generate template
    const buffer = await generateAssetBulkTemplate({
      quantity: parseInt(quantity),
      product
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=bulk_assets_template_${quantity}_items.xlsx`);
    res.send(buffer);
  })
);

// POST /assets/parse-bulk-file - Parse uploaded Excel file and return validated data
router.post('/parse-bulk-file',
  requireDynamicPermission(),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return sendError(res, 'No file uploaded', 400);
    }

    const { product_id } = req.body;

    if (!product_id) {
      return sendError(res, 'product_id is required', 400);
    }

    try {
      const assets = await parseAssetBulkFile(req.file.buffer, product_id);

      // Check for existing serial numbers in database
      const pool = await connectDB();
      const serialNumbers = assets.map(a => a.serial_number);

      const request = pool.request();
      serialNumbers.forEach((serial, index) => {
        request.input(`serial${index}`, sql.VarChar(100), serial);
      });

      const existingSerials = await request.query(`
        SELECT serial_number
        FROM assets
        WHERE serial_number IN (${serialNumbers.map((_, i) => `@serial${i}`).join(',')})
      `);

      if (existingSerials.recordset.length > 0) {
        const existing = existingSerials.recordset.map(r => r.serial_number);
        return sendError(res, `Serial numbers already exist in database: ${existing.join(', ')}`, 400);
      }

      return sendSuccess(res, assets, 'File parsed successfully');
    } catch (error) {
      return sendError(res, error.message, 400);
    }
  })
);

// GET /assets/legacy-template - Generate Excel template for legacy asset upload
router.get('/legacy-template',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const pool = await connectDB();

    // Fetch all reference data in parallel
    const [productsResult, usersResult, vendorsResult] = await Promise.all([
      pool.request().query(`
        SELECT
          p.id, p.name, p.model,
          c.name as category_name,
          o.name as oem_name
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN oems o ON p.oem_id = o.id
        WHERE p.is_active = 1
        ORDER BY p.name
      `),
      pool.request().query(`
        SELECT
          user_id, first_name, last_name, email, employee_id,
          d.department_name
        FROM USER_MASTER u
        LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
        WHERE u.is_active = 1
        ORDER BY u.first_name, u.last_name
      `),
      pool.request().query('SELECT id, name FROM vendors WHERE is_active = 1 ORDER BY name')
    ]);

    // Generate template
    const buffer = await generateLegacyAssetTemplate({
      products: productsResult.recordset,
      users: usersResult.recordset,
      vendors: vendorsResult.recordset
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=legacy_asset_upload_template.xlsx');
    res.send(buffer);
  })
);

// POST /assets/legacy-validate - Validate legacy asset upload file
router.post('/legacy-validate',
  requireDynamicPermission(),
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return sendError(res, 'No file uploaded', 400);
    }

    const pool = await connectDB();

    // Fetch reference data for validation
    const [productsResult, usersResult, vendorsResult, serialNumbersResult] = await Promise.all([
      pool.request().query(`
        SELECT
          p.id, p.name, p.model,
          c.name as category_name,
          o.name as oem_name
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN oems o ON p.oem_id = o.id
        WHERE p.is_active = 1
      `),
      pool.request().query(`
        SELECT
          user_id, first_name, last_name, email, employee_id,
          d.department_name
        FROM USER_MASTER u
        LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
        WHERE u.is_active = 1
      `),
      pool.request().query('SELECT id, name FROM vendors WHERE is_active = 1'),
      pool.request().query('SELECT LOWER(serial_number) as serial_number FROM assets WHERE serial_number IS NOT NULL')
    ]);

    const existingSerialNumbers = serialNumbersResult.recordset.map(r => r.serial_number);

    try {
      const validationResult = await parseLegacyAssetFile(req.file.buffer, {
        products: productsResult.recordset,
        users: usersResult.recordset,
        vendors: vendorsResult.recordset,
        existingSerialNumbers
      });

      return sendSuccess(res, validationResult, 'File validated successfully');
    } catch (error) {
      return sendError(res, error.message, 400);
    }
  })
);

// // POST /assets/legacy-import - Execute legacy asset import
// router.post('/legacy-import',
//   requireDynamicPermission(),
//   asyncHandler(async (req, res) => {
//     const { assets } = req.body;

//     if (!assets || !Array.isArray(assets) || assets.length === 0) {
//       return sendError(res, 'No assets provided for import', 400);
//     }

//     const pool = await connectDB();
//     const results = {
//       successful: [],
//       failed: []
//     };

//     // Process in batches of 100
//     const batchSize = 100;
//     for (let i = 0; i < assets.length; i += batchSize) {
//       const batch = assets.slice(i, i + batchSize);

//       for (const asset of batch) {
//         try {
//           // Extract component hierarchy fields
//           const asset_type = asset.asset_type || 'standalone';
//           const parent_serial_number = asset.parent_serial_number; // CHANGED: from parent_asset_tag
//           const installation_notes = asset.installation_notes;

//           // Resolve parent_serial_number to parent_asset_id if provided
//           let parentAssetId = null;
//           if (parent_serial_number) {
//             const parentResult = await pool.request()
//               .input('serialNumber', sql.VarChar(100), parent_serial_number)
//               .query('SELECT id, asset_type FROM assets WHERE serial_number = @serialNumber AND is_active = 1');

//             if (parentResult.recordset.length === 0) {
//               throw new Error(`Parent asset not found with serial number: ${parent_serial_number}`);
//             }

//             const parentAsset = parentResult.recordset[0];
//             if (parentAsset.asset_type === 'component') {
//               throw new Error('Cannot install component into another component');
//             }

//             parentAssetId = parentAsset.id;
//           }

//           const assetId = uuidv4();

//           // Validate component installation if it's a component
//           if (asset_type === 'component' && parentAssetId) {
//             const validationResult = await pool.request()
//               .input('component_id', sql.UniqueIdentifier, assetId)
//               .input('parent_id', sql.UniqueIdentifier, parentAssetId)
//               .output('is_valid', sql.Bit)
//               .output('error_message', sql.VarChar(500))
//               .execute('sp_validate_component_installation');

//             if (!validationResult.output.is_valid) {
//               throw new Error(validationResult.output.error_message);
//             }
//           }

//           // Get product name for asset_tag generation
//           const productResult = await pool.request()
//             .input('productId', sql.UniqueIdentifier, asset.product_id)
//             .query('SELECT name FROM products WHERE id = @productId');

//           if (productResult.recordset.length === 0) {
//             throw new Error('Product not found');
//           }

//           const productName = productResult.recordset[0].name;

//           // Auto-generate asset_tag from product name
//           const assetTag = await generateUniqueAssetTag(productName, asset.product_id);

//           // Get location from assigned user if available
//           let userLocationId = null;
//           if (asset.assigned_to) {
//             const userResult = await pool.request()
//               .input('userId', sql.UniqueIdentifier, asset.assigned_to)
//               .query('SELECT location_id FROM USER_MASTER WHERE user_id = @userId');
//             if (userResult.recordset.length > 0) {
//               userLocationId = userResult.recordset[0].location_id;
//             }
//           }

//           // Generate unique tag_no
//           const tagNo = await generateUniqueTagNo(assetTag, userLocationId);

//           // Determine final status for components
//           // Components with parent = 'in_use', spare components without parent = respect user selection
//           // const finalStatus = (asset_type === 'component' && asset.parent_asset_id) ? 'in_use' : asset.status;
//           const finalStatus = (asset_type === 'component' && parentAssetId) ? 'in_use' : asset.status;

//           await pool.request()
//             .input('id', sql.UniqueIdentifier, assetId)
//             .input('assetTag', sql.VarChar(50), assetTag)
//             .input('tagNo', sql.VarChar(100), tagNo)
//             .input('serialNumber', sql.VarChar(100), asset.serial_number)
//             .input('ipAddress', sql.VarChar(45), asset.ip_address || null)
//             .input('hostname', sql.VarChar(255), asset.hostname || null)
//             .input('productId', sql.UniqueIdentifier, asset.product_id || null)
//             .input('assignedTo', sql.UniqueIdentifier, asset.assigned_to || null)
//             .input('status', sql.VarChar(20), finalStatus)
//             .input('conditionStatus', sql.VarChar(20), asset.condition_status)
//             .input('importance', sql.VarChar(20), asset.importance || 'medium')
//             .input('purchaseDate', sql.Date, asset.purchase_date)
//             .input('purchaseCost', sql.Decimal(10, 2), asset.purchase_cost)
//             .input('warrantyStartDate', sql.Date, asset.warranty_start_date || null)
//             .input('warrantyEndDate', sql.Date, asset.warranty_end_date)
//             .input('eolDate', sql.Date, asset.eol_date || null)
//             .input('eosDate', sql.Date, asset.eos_date || null)
//             .input('notes', sql.NVarChar(sql.MAX), asset.notes)
//             .input('assetType', sql.VarChar(20), asset_type)
//             .input('parentAssetId', sql.UniqueIdentifier, parentAssetId || null)
//             .input('installationDate', sql.DateTime, asset_type === 'component' ? new Date() : null)
//             .input('installationNotes', sql.Text, installation_notes)
//             .input('vendorId', sql.UniqueIdentifier, asset.vendor_id || null)
//             .input('invoiceNumber', sql.VarChar(100), asset.invoice_number || null)
//             // .input('locationId', sql.UniqueIdentifier, userLocationId || null)
//             // .input('departmentId', sql.UniqueIdentifier, asset.department_id || null)
//             .input('locationId', sql.UniqueIdentifier, null)
//             .input('departmentId', sql.UniqueIdentifier, null)
//             .input('isStandbyAsset', sql.Bit, asset.is_standby_asset ? 1 : 0)
//             .input('standbyAvailable', sql.Bit, asset.standby_available ? 1 : 0)
//             .query(`
//               INSERT INTO assets (
//                 id, asset_tag, tag_no, serial_number, ip_address, hostname, product_id, assigned_to,
//                 status, condition_status, importance, purchase_date, purchase_cost,
//                 warranty_start_date, warranty_end_date, eol_date, eos_date,
//                 notes, is_active,
//                 asset_type, parent_asset_id, installation_date, installation_notes,
//                 vendor_id, invoice_number, is_standby_asset, standby_available,
//                 created_at, updated_at, location_id, department_id
//               ) VALUES (
//                 @id, @assetTag, @tagNo, @serialNumber, @productId, @assignedTo, @ipAddress, @hostname,
//                 @status, @conditionStatus, @importance, @purchaseDate, @purchaseCost,
//                 @warrantyStartDate, @warrantyEndDate, @eolDate, @eosDate,
//                 @notes, 1,
//                 @assetType, @parentAssetId, @installationDate, @installationNotes,
//                 @vendorId, @invoiceNumber, @isStandbyAsset, @standbyAvailable,
//                 GETUTCDATE(), GETUTCDATE(),  @locationId, @departmentId
//               )
//             `);

//           // Install additional software (from Additional Software sheet)
//           if (asset.additional_software && asset.additional_software.length > 0) {
//             for (const software of asset.additional_software) {
//               if (software.software_name) {
//                 const softwareProductId = await findSoftwareProductByName(pool, software.software_name);
//                 if (softwareProductId) {
//                   await installSoftware(
//                     pool,
//                     assetId,
//                     softwareProductId,
//                     software.software_type || 'application',
//                     software.license_key,
//                     software.license_type || 'retail',
//                     software.activation_date,
//                     software.expiration_date,
//                     software.notes,
//                     software.license_id || null
//                   );
//                 }
//               }
//             }
//           }

//           results.successful.push({
//             row: asset.row_number,
//             serial_number: asset.serial_number
//           });
//         } catch (error) {
//           results.failed.push({
//             row: asset.row_number,
//             serial_number: asset.serial_number,
//             error: error.message
//           });
//         }
//       }
//     }

//     return sendSuccess(res, {
//       total: assets.length,
//       successful: results.successful.length,
//       failed: results.failed.length,
//       details: results
//     }, 'Legacy import completed');
//   })
// );

// POST /assets/legacy-import - Execute legacy asset import
router.post('/legacy-import',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const { assets } = req.body;

    if (!assets || !Array.isArray(assets) || assets.length === 0) {
      return sendError(res, 'No assets provided for import', 400);
    }

    const pool = await connectDB();
    const results = {
      successful: [],
      failed: []
    };

    // Process in batches of 100
    const batchSize = 100;
    for (let i = 0; i < assets.length; i += batchSize) {
      const batch = assets.slice(i, i + batchSize);

      // for (const asset of batch) {
      //   try {

      for (const asset of batch) {
            let transaction = null;
            let transactionStarted = false;
          
            try {
          // Extract component hierarchy fields
          const asset_type = asset.asset_type || 'standalone';
          const parent_serial_number = asset.parent_serial_number; // CHANGED: from parent_asset_tag
          const installation_notes = asset.installation_notes;

          // Resolve parent_serial_number to parent_asset_id if provided
          let parentAssetId = null;
          if (parent_serial_number) {
            const parentResult = await pool.request()
              .input('serialNumber', sql.VarChar(100), parent_serial_number)
              .query('SELECT id, asset_type FROM assets WHERE serial_number = @serialNumber AND is_active = 1');

            if (parentResult.recordset.length === 0) {
              throw new Error(`Parent asset not found with serial number: ${parent_serial_number}`);
            }

            const parentAsset = parentResult.recordset[0];
            if (parentAsset.asset_type === 'component') {
              throw new Error('Cannot install component into another component');
            }

            parentAssetId = parentAsset.id;
          }

          const assetId = uuidv4();

          // Validate component installation if it's a component
          // if (asset_type === 'component' && parentAssetId) {
          //   const validationResult = await pool.request()
          //     .input('component_id', sql.UniqueIdentifier, assetId)
          //     .input('parent_id', sql.UniqueIdentifier, parentAssetId)
          //     .output('is_valid', sql.Bit)
          //     .output('error_message', sql.VarChar(500))
          //     .execute('sp_validate_component_installation');

          //   if (!validationResult.output.is_valid) {
          //     throw new Error(validationResult.output.error_message);
          //   }
          // }

          // Get product name for asset_tag generation
          const productResult = await pool.request()
            .input('productId', sql.UniqueIdentifier, asset.product_id)
            .query('SELECT name FROM products WHERE id = @productId');

          if (productResult.recordset.length === 0) {
            throw new Error('Product not found');
          }

          const productName = productResult.recordset[0].name;

          // Auto-generate asset_tag from product name
          const assetTag = await generateUniqueAssetTag(productName, asset.product_id);

          // Get location from assigned user if available
          let userLocationId = null;
          if (asset.assigned_to) {
            const userResult = await pool.request()
              .input('userId', sql.UniqueIdentifier, asset.assigned_to)
              .query('SELECT location_id FROM USER_MASTER WHERE user_id = @userId');
            if (userResult.recordset.length > 0) {
              userLocationId = userResult.recordset[0].location_id;
            }
          }

          // Generate unique tag_no
          const tagNo = await generateUniqueTagNo(assetTag, userLocationId);

          // Determine final status for components
          // Components with parent = 'in_use', spare components without parent = respect user selection
          // const finalStatus = (asset_type === 'component' && asset.parent_asset_id) ? 'in_use' : asset.status;
          // const finalStatus = (asset_type === 'component' && parentAssetId) ? 'in_use' : asset.status;

          // await pool.request()

              const finalStatus = (asset_type === 'component' && parentAssetId)
                ? 'in_use' : asset.status;
              
              // Start transaction before inserting the asset
              transaction = new sql.Transaction(pool);
              await transaction.begin();
              transactionStarted = true;
              
              await transaction.request()
            .input('id', sql.UniqueIdentifier, assetId)
            .input('assetTag', sql.VarChar(50), assetTag)
            .input('tagNo', sql.VarChar(100), tagNo)
            .input('serialNumber', sql.VarChar(100), asset.serial_number)
            .input('ipAddress', sql.VarChar(45), asset.ip_address || null)
            .input('hostname', sql.VarChar(255), asset.hostname || null)
            .input('productId', sql.UniqueIdentifier, asset.product_id || null)
            .input('assignedTo', sql.UniqueIdentifier, asset.assigned_to || null)
            .input('status', sql.VarChar(20), finalStatus)
            .input('conditionStatus', sql.VarChar(20), asset.condition_status)
            .input('importance', sql.VarChar(20), asset.importance || 'medium')
            .input('purchaseDate', sql.Date, asset.purchase_date)
            .input('purchaseCost', sql.Decimal(10, 2), asset.purchase_cost)
            .input('warrantyStartDate', sql.Date, asset.warranty_start_date || null)
            .input('warrantyEndDate', sql.Date, asset.warranty_end_date)
            .input('eolDate', sql.Date, asset.eol_date || null)
            .input('eosDate', sql.Date, asset.eos_date || null)
            .input('notes', sql.NVarChar(sql.MAX), asset.notes)
            .input('assetType', sql.VarChar(20), asset_type)
            .input('parentAssetId', sql.UniqueIdentifier, null)    
            .input('installationDate', sql.DateTime, null)
            .input('installationNotes', sql.Text, installation_notes)
            .input('vendorId', sql.UniqueIdentifier, asset.vendor_id || null)
            .input('invoiceNumber', sql.VarChar(100), asset.invoice_number || null)
            .input('locationId', sql.UniqueIdentifier, null)
            .input('departmentId', sql.UniqueIdentifier, null)
            .input('isStandbyAsset', sql.Bit, asset.is_standby_asset ? 1 : 0)
            .input('standbyAvailable', sql.Bit, asset.standby_available ? 1 : 0)
            // .query(`
            //   INSERT INTO assets (
            //     id, asset_tag, tag_no, serial_number, ip_address, hostname, product_id, assigned_to,
            //     status, condition_status, importance, purchase_date, purchase_cost,
            //     warranty_start_date, warranty_end_date, eol_date, eos_date,
            //     notes, is_active,
            //     asset_type, parent_asset_id, installation_date, installation_notes,
            //     vendor_id, invoice_number, is_standby_asset, standby_available,
            //     created_at, updated_at, location_id, department_id
            //   ) VALUES (
            //     @id, @assetTag, @tagNo, @serialNumber, @productId, @assignedTo, @ipAddress, @hostname,
            //     @status, @conditionStatus, @importance, @purchaseDate, @purchaseCost,
            //     @warrantyStartDate, @warrantyEndDate, @eolDate, @eosDate,
            //     @notes, 1,
            //     @assetType, @parentAssetId, @installationDate, @installationNotes,
            //     @vendorId, @invoiceNumber, @isStandbyAsset, @standbyAvailable,
            //     GETUTCDATE(), GETUTCDATE(),  @locationId, @departmentId
            //   )
            // `);

           .query(`
              INSERT INTO assets (
                id, asset_tag, tag_no, serial_number, ip_address, hostname, product_id, assigned_to,
                status, condition_status, importance, purchase_date, purchase_cost,
                warranty_start_date, warranty_end_date, eol_date, eos_date,
                notes, is_active,
                asset_type, parent_asset_id, installation_date, installation_notes,
                vendor_id, invoice_number, is_standby_asset, standby_available,
                created_at, updated_at, location_id, department_id
              ) VALUES (
    @id,
    @assetTag,
    @tagNo,
    @serialNumber,
    @ipAddress,
    @hostname,
    @productId,
    @assignedTo,
    @status,
    @conditionStatus,
    @importance,
    @purchaseDate,
    @purchaseCost,
    @warrantyStartDate,
    @warrantyEndDate,
    @eolDate,
    @eosDate,
    @notes,
    1,
    @assetType,
    @parentAssetId,
    @installationDate,
    @installationNotes,
    @vendorId,
    @invoiceNumber,
    @isStandbyAsset,
    @standbyAvailable,
    GETUTCDATE(),
    GETUTCDATE(),
    @locationId,
    @departmentId
)            `);


              // Validate and link component to parent asset
if (asset_type === 'component' && parentAssetId) {

  // Component now exists in assets table.
  // Validate installation using existing stored procedure.
  const validationResult = await transaction.request()
    .input('component_id', sql.UniqueIdentifier, assetId)
    .input('parent_id', sql.UniqueIdentifier, parentAssetId)
    .output('is_valid', sql.Bit)
    .output('error_message', sql.VarChar(500))
    .execute('sp_validate_component_installation');

  if (!validationResult.output.is_valid) {
    throw new Error(
      validationResult.output.error_message ||
      'Component installation validation failed'
    );
  }

  // Update parent relationship after successful validation
  await transaction.request()
    .input('componentId', sql.UniqueIdentifier, assetId)
    .input('parentAssetId', sql.UniqueIdentifier, parentAssetId)
    .input('installationNotes', sql.Text, installation_notes || null)
    .query(`
      UPDATE assets
      SET
        parent_asset_id = @parentAssetId,
        installation_date = GETUTCDATE(),
        installation_notes = @installationNotes,
        status = 'in_use',
        updated_at = GETUTCDATE()
      WHERE id = @componentId
    `);
}

// Commit transaction after successful insertion and linking
await transaction.commit();
transactionStarted = false;

          // Install additional software (from Additional Software sheet)
          if (asset.additional_software && asset.additional_software.length > 0) {
            for (const software of asset.additional_software) {
              if (software.software_name) {
                const softwareProductId = await findSoftwareProductByName(pool, software.software_name);
                if (softwareProductId) {
                  await installSoftware(
                    pool,
                    assetId,
                    softwareProductId,
                    software.software_type || 'application',
                    software.license_key,
                    software.license_type || 'retail',
                    software.activation_date,
                    software.expiration_date,
                    software.notes,
                    software.license_id || null
                  );
                }
              }
            }
          }

          results.successful.push({
            row: asset.row_number,
            serial_number: asset.serial_number
          });
        // } catch (error) {
        //   results.failed.push({
        //     row: asset.row_number,
        //     serial_number: asset.serial_number,
        //     error: error.message
        //   });

              } catch (error) {

  // Roll back asset insertion if validation or linking fails
  if (transaction && transactionStarted) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error('Legacy import rollback error:', rollbackError);
    }
  }

  console.error(
    `Legacy import failed for serial number ${asset.serial_number}:`,
    error
  );

  results.failed.push({
    row: asset.row_number,
    serial_number: asset.serial_number,
    error: error.message
  });
}
        }
      }
    

    return sendSuccess(res, {
      total: assets.length,
      successful: results.successful.length,
      failed: results.failed.length,
      details: results
    }, 'Legacy import completed');
  })
);

// GET /assets/dropdown - Get assets for dropdown/selection
// IMPORTANT: This must be BEFORE /:id routes to avoid treating "dropdown" as a UUID
router.get('/dropdown',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const {
      status,
      category_id,
      location_id,
      department_id,
      available_only,
      asset_type,
      exclude_standby,        // NEW: Exclude standby pool assets
      exclude_components,     // NEW: Exclude already-installed components
      exclude_assigned        // NEW: Exclude assigned assets
    } = req.query;

    const pool = await connectDB();
    const request = pool.request();

    let query = `
      SELECT
        a.id,
        a.asset_tag as label,
        a.id as value,
        a.status,
        a.asset_type,
        a.serial_number,
        a.assigned_to,
        a.parent_asset_id,
        a.is_standby_asset,
        p.name as product_name,
        l.name as location_name
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
      LEFT JOIN locations l ON a.location_id = l.id
      WHERE a.is_active = 1
    `;

    // Base filters
    if (available_only === 'true') {
      query += ' AND a.status = \'available\'';
      query += ' AND a.assigned_to IS NULL';  // Must not be assigned
    }

    if (status) {
      query += ' AND a.status = @status';
      request.input('status', sql.VarChar(20), status);
    }

    if (asset_type) {
      query += ' AND a.asset_type = @assetType';
      request.input('assetType', sql.VarChar(20), asset_type);
    }

    if (category_id) {
      query += ' AND p.category_id = @categoryId';
      request.input('categoryId', sql.UniqueIdentifier, category_id);
    }

    // if (location_id) {
    //   query += ' AND u.location_id = @locationId';
    //   request.input('locationId', sql.UniqueIdentifier, location_id);
    // }


   if (location_id) {
  query += `
    AND a.location_id = @locationId
  `;

  request.input('locationId', sql.UniqueIdentifier, location_id);
}

    // NEW: Component Installation Specific Filters
    if (exclude_standby === 'true') {
      query += ' AND a.is_standby_asset = 0';  // Not in standby pool
    }

    if (exclude_components === 'true') {
      query += ' AND a.parent_asset_id IS NULL';  // Not already a component
    }

    if (exclude_assigned === 'true') {
      query += ' AND a.assigned_to IS NULL';  // Not assigned to user
    }

    // Exclude assets with active standby assignments (they're loaned out)
    query += `
      AND NOT EXISTS (
        SELECT 1 FROM STANDBY_ASSIGNMENTS sa
        WHERE sa.standby_asset_id = a.id AND sa.status = 'active'
      )
    `;

    query += ' ORDER BY a.asset_tag';

    const result = await request.query(query);

    sendSuccess(res, result.recordset, 'Assets dropdown retrieved successfully');
  })
);

// GET /assets/:id/software - Get all software installed on an asset
// NOTE: This route MUST come before GET /:id to avoid route conflicts
router.get('/:id/software',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const pool = await connectDB();

    // Check if asset exists
    const assetCheck = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT id FROM assets WHERE id = @id AND is_active = 1');

    if (assetCheck.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    // Get all software installations for this asset
    const result = await pool.request()
      .input('assetId', sql.UniqueIdentifier, id)
      .query(`
        SELECT
          si.id,
          si.asset_id,
          si.software_product_id,
          si.software_type,
          si.license_key,
          si.activation_date as installation_date,
          si.installation_method,
          si.notes,
          si.is_active,
          si.license_id,
          p.name as software_name,
          p.model as software_version,
          p.description as software_description,
          c.name as category_name,
          sc.name as subcategory_name,
          installer.first_name + ' ' + installer.last_name as installed_by_name,
          sl.license_name,
          sl.license_type,
          sl.total_licenses,
          sl.expiration_date as license_expiration_date,
          (SELECT COUNT(*) FROM asset_software_installations WHERE license_id = sl.id AND is_active = 1) as allocated_licenses,
          CASE
            WHEN sl.expiration_date IS NULL THEN 'Perpetual'
            WHEN sl.expiration_date < CAST(GETUTCDATE() AS DATE) THEN 'Expired'
            WHEN sl.expiration_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(day, 30, CAST(GETUTCDATE() AS DATE)) THEN 'Expiring Soon'
            ELSE 'Active'
          END as license_status,
          DATEDIFF(day, CAST(GETUTCDATE() AS DATE), sl.expiration_date) as days_until_expiration
        FROM asset_software_installations si
        INNER JOIN products p ON si.software_product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN categories sc ON p.subcategory_id = sc.id
        LEFT JOIN USER_MASTER installer ON si.installed_by = installer.user_id
        LEFT JOIN SOFTWARE_LICENSES sl ON si.license_id = sl.id
        WHERE si.asset_id = @assetId AND si.is_active = 1
        ORDER BY si.software_type, p.name
      `);

    sendSuccess(res, result.recordset, 'Software installations retrieved successfully');
  })
);

// ============================================
// LIFECYCLE MANAGEMENT ENDPOINTS
// (Must be before /:id routes to avoid conflicts)
// ============================================

// GET /assets/lifecycle - Get assets with lifecycle alerts (warranty, EOL, EOS)
router.get('/lifecycle',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const {
      page = 1,
      limit = 20,
      alertType,        // warranty_90, warranty_60, warranty_30, warranty_expired, eol_approaching, eol_reached, eos_approaching, eos_reached
      category_id,
      status,
      search,
      sortBy = 'days_remaining',
      sortOrder = 'ASC'
    } = req.query;

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const pool = await connectDB();

    // Build WHERE conditions
    let whereConditions = ['a.is_active = 1'];
    const request = pool.request();

    // Alert type filter - determines which lifecycle issue to show
    if (alertType) {
      switch (alertType) {
        case 'warranty_90':
          whereConditions.push(`a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN DATEADD(day, 61, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 90, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'warranty_60':
          whereConditions.push(`a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN DATEADD(day, 31, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 60, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'warranty_30':
          whereConditions.push(`a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(day, 30, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'warranty_expired':
          whereConditions.push(`a.warranty_end_date IS NOT NULL AND a.warranty_end_date < CAST(GETUTCDATE() AS DATE)`);
          break;
        case 'eol_approaching':
          whereConditions.push(`a.eol_date IS NOT NULL AND a.eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'eol_reached':
          whereConditions.push(`a.eol_date IS NOT NULL AND a.eol_date < CAST(GETUTCDATE() AS DATE)`);
          break;
        case 'eos_approaching':
          whereConditions.push(`a.eos_date IS NOT NULL AND a.eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'eos_reached':
          whereConditions.push(`a.eos_date IS NOT NULL AND a.eos_date < CAST(GETUTCDATE() AS DATE)`);
          break;
        case 'all_warranty':
          whereConditions.push(`a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 90, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'all_eol':
          whereConditions.push(`a.eol_date IS NOT NULL AND a.eol_date <= DATEADD(month, 6, CAST(GETUTCDATE() AS DATE))`);
          break;
        case 'all_eos':
          whereConditions.push(`a.eos_date IS NOT NULL AND a.eos_date <= DATEADD(month, 3, CAST(GETUTCDATE() AS DATE))`);
          break;
        default:
          // Show all lifecycle issues
          whereConditions.push(`(
            (a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)))
            OR (a.eol_date IS NOT NULL AND a.eol_date <= DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)))
            OR (a.eos_date IS NOT NULL AND a.eos_date <= DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)))
          )`);
      }
    } else {
      // Default: show all assets with any lifecycle alert
      whereConditions.push(`(
        (a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)))
        OR (a.eol_date IS NOT NULL AND a.eol_date <= DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)))
        OR (a.eos_date IS NOT NULL AND a.eos_date <= DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)))
      )`);
    }

    if (category_id) {
      whereConditions.push('p.category_id = @category_id');
      request.input('category_id', sql.UniqueIdentifier, category_id);
    }

    if (status) {
      whereConditions.push('a.status = @status');
      request.input('status', sql.VarChar(20), status);
    }

    if (search) {
      whereConditions.push('(a.asset_tag LIKE @search OR a.serial_number LIKE @search OR p.name LIKE @search OR p.model LIKE @search)');
      request.input('search', sql.VarChar(255), `%${search}%`);
    }

    const whereClause = whereConditions.join(' AND ');

    // Get total count
    const countResult = await request.query(`
      SELECT COUNT(*) as total
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      WHERE ${whereClause}
    `);
    const total = countResult.recordset[0].total;

    // Determine sort column
    let orderByClause = 'days_remaining ASC';
    if (sortBy === 'asset_tag') orderByClause = `a.asset_tag ${sortOrder}`;
    else if (sortBy === 'warranty_end_date') orderByClause = `a.warranty_end_date ${sortOrder}`;
    else if (sortBy === 'eol_date') orderByClause = `a.eol_date ${sortOrder}`;
    else if (sortBy === 'eos_date') orderByClause = `a.eos_date ${sortOrder}`;
    else if (sortBy === 'product_name') orderByClause = `p.name ${sortOrder}`;

    // Get paginated data with lifecycle calculations
    const dataRequest = pool.request();
    if (category_id) dataRequest.input('category_id', sql.UniqueIdentifier, category_id);
    if (status) dataRequest.input('status', sql.VarChar(20), status);
    if (search) dataRequest.input('search', sql.VarChar(255), `%${search}%`);
    dataRequest.input('limit', sql.Int, parseInt(limit));
    dataRequest.input('offset', sql.Int, offset);

    const dataResult = await dataRequest.query(`
      SELECT
        a.id,
        a.asset_tag,
        a.serial_number,
        a.status,
        a.condition_status,
        a.warranty_start_date,
        a.warranty_end_date,
        a.eol_date,
        a.eos_date,
        a.purchase_date,
        a.purchase_cost,
        a.assigned_to,
        p.id as product_id,
        p.name as product_name,
        p.model as product_model,
        c.name as category_name,
        o.name as oem_name,
        u.first_name + ' ' + u.last_name as assigned_to_name,
        u.employee_id as assigned_to_employee_code,
        d.department_name as department_name,
        -- Calculate days remaining for each lifecycle date
        DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date) as warranty_days_remaining,
        DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date) as eol_days_remaining,
        DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date) as eos_days_remaining,
        -- Calculate the minimum days remaining (most urgent)
        CASE
          WHEN a.warranty_end_date IS NOT NULL AND a.eol_date IS NOT NULL AND a.eos_date IS NOT NULL THEN
            CASE
              WHEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
                   AND DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
                THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date)
              WHEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
                THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
              ELSE DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
            END
          WHEN a.warranty_end_date IS NOT NULL AND a.eol_date IS NOT NULL THEN
            CASE WHEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
              THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date)
              ELSE DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
            END
          WHEN a.warranty_end_date IS NOT NULL AND a.eos_date IS NOT NULL THEN
            CASE WHEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
              THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date)
              ELSE DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
            END
          WHEN a.eol_date IS NOT NULL AND a.eos_date IS NOT NULL THEN
            CASE WHEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date) <= DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
              THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
              ELSE DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
            END
          WHEN a.warranty_end_date IS NOT NULL THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.warranty_end_date)
          WHEN a.eol_date IS NOT NULL THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eol_date)
          WHEN a.eos_date IS NOT NULL THEN DATEDIFF(day, CAST(GETUTCDATE() AS DATE), a.eos_date)
          ELSE 9999
        END as days_remaining,
        -- Determine alert type
        CASE
          WHEN a.eos_date IS NOT NULL AND a.eos_date < CAST(GETUTCDATE() AS DATE) THEN 'eos_reached'
          WHEN a.eol_date IS NOT NULL AND a.eol_date < CAST(GETUTCDATE() AS DATE) THEN 'eol_reached'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date < CAST(GETUTCDATE() AS DATE) THEN 'warranty_expired'
          WHEN a.eos_date IS NOT NULL AND a.eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 'eos_approaching'
          WHEN a.eol_date IS NOT NULL AND a.eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 'eol_approaching'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(day, 30, CAST(GETUTCDATE() AS DATE)) THEN 'warranty_30'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN DATEADD(day, 31, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 60, CAST(GETUTCDATE() AS DATE)) THEN 'warranty_60'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date BETWEEN DATEADD(day, 61, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)) THEN 'warranty_90'
          ELSE 'none'
        END as alert_type,
        -- Recommended action
        CASE
          WHEN a.eos_date IS NOT NULL AND a.eos_date < CAST(GETUTCDATE() AS DATE) THEN 'Dispose'
          WHEN a.eol_date IS NOT NULL AND a.eol_date < CAST(GETUTCDATE() AS DATE) THEN 'Replace'
          WHEN a.eos_date IS NOT NULL AND a.eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 'Replace'
          WHEN a.eol_date IS NOT NULL AND a.eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 'Replace'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date < CAST(GETUTCDATE() AS DATE) THEN 'Renew'
          WHEN a.warranty_end_date IS NOT NULL AND a.warranty_end_date <= DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)) THEN 'Renew'
          ELSE 'No Action'
        END as recommended_action
      FROM assets a
      INNER JOIN products p ON a.product_id = p.id
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN oems o ON p.oem_id = o.id
      LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
      LEFT JOIN DEPARTMENT_MASTER d ON u.department_id = d.department_id
      WHERE ${whereClause}
      ORDER BY ${orderByClause}
      OFFSET @offset ROWS
      FETCH NEXT @limit ROWS ONLY
    `);

    sendSuccess(res, {
      assets: dataResult.recordset,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit))
      }
    }, 'Lifecycle assets retrieved successfully');
  })
);

// GET /assets/lifecycle/statistics - Get lifecycle statistics summary
router.get('/lifecycle/statistics',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const pool = await connectDB();

    const result = await pool.request().query(`
      SELECT
        -- Warranty alerts (granular)
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN DATEADD(day, 61, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as warranty_90_days,
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN DATEADD(day, 31, CAST(GETUTCDATE() AS DATE)) AND DATEADD(day, 60, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as warranty_60_days,
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(day, 30, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as warranty_30_days,
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as warranty_expired,
        -- EOL alerts
        SUM(CASE WHEN eol_date IS NOT NULL AND eol_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eol_approaching,
        SUM(CASE WHEN eol_date IS NOT NULL AND eol_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eol_reached,
        -- EOS alerts
        SUM(CASE WHEN eos_date IS NOT NULL AND eos_date BETWEEN CAST(GETUTCDATE() AS DATE) AND DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as eos_approaching,
        SUM(CASE WHEN eos_date IS NOT NULL AND eos_date < CAST(GETUTCDATE() AS DATE) THEN 1 ELSE 0 END) as eos_reached,
        -- Totals
        SUM(CASE WHEN warranty_end_date IS NOT NULL AND warranty_end_date <= DATEADD(day, 90, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as total_warranty_alerts,
        SUM(CASE WHEN eol_date IS NOT NULL AND eol_date <= DATEADD(month, 6, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as total_eol_alerts,
        SUM(CASE WHEN eos_date IS NOT NULL AND eos_date <= DATEADD(month, 3, CAST(GETUTCDATE() AS DATE)) THEN 1 ELSE 0 END) as total_eos_alerts,
        COUNT(*) as total_assets
      FROM assets
      WHERE is_active = 1
    `);

    const stats = result.recordset[0];

    sendSuccess(res, {
      warranty: {
        days_90: stats.warranty_90_days,
        days_60: stats.warranty_60_days,
        days_30: stats.warranty_30_days,
        expired: stats.warranty_expired,
        total: stats.total_warranty_alerts
      },
      eol: {
        approaching: stats.eol_approaching,
        reached: stats.eol_reached,
        total: stats.total_eol_alerts
      },
      eos: {
        approaching: stats.eos_approaching,
        reached: stats.eos_reached,
        total: stats.total_eos_alerts
      },
      total_assets: stats.total_assets,
      total_alerts: stats.total_warranty_alerts + stats.total_eol_alerts + stats.total_eos_alerts
    }, 'Lifecycle statistics retrieved successfully');
  })
);

// GET /assets/:id - Get asset by ID
router.get('/:id',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const pool = await connectDB();
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        SELECT
          a.id, a.asset_tag, a.status, a.condition_status, a.importance, a.purchase_date,
          a.warranty_start_date, a.warranty_end_date,
          a.purchase_cost, a.notes, a.created_at, a.updated_at,
          a.eol_date, a.eos_date,
          a.product_id, p.name as product_name, p.model as product_model, p.description as product_description,
          p.specifications, p.warranty_period,
          a.location_id as location_id, a.department_id as department_id, l.name as location_name, l.address as location_address, d.name as department_name,
          a.assigned_to, u.first_name + ' ' + u.last_name as assigned_user_name,
          u.email as assigned_user_email, u.employee_id,
          c.id as category_id, c.name as category_name,
          sc.id as subcategory_id, sc.name as subcategory_name,
          o.id as oem_id, o.name as oem_name, o.contact_person as oem_contact,
          CASE
            WHEN a.warranty_end_date IS NULL THEN 'No Warranty'
            WHEN a.warranty_end_date < GETUTCDATE() THEN 'Expired'
            WHEN a.warranty_end_date BETWEEN GETUTCDATE() AND DATEADD(day, 30, GETUTCDATE()) THEN 'Expiring Soon'
            ELSE 'Active'
          END as warranty_status,
          DATEDIFF(day, GETUTCDATE(), a.warranty_end_date) as warranty_days_remaining
        FROM assets a
        INNER JOIN products p ON a.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN categories sc ON p.subcategory_id = sc.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
        LEFT JOIN locations l ON a.location_id = l.id
        WHERE a.id = @id AND a.is_active = 1
      `);

    if (result.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = result.recordset[0];

    // Parse specifications JSON if available
    if (asset.specifications) {
      try {
        asset.specifications = JSON.parse(asset.specifications);
      } catch (e) {
        asset.specifications = null;
      }
    }

    sendSuccess(res, asset, 'Asset retrieved successfully');
  })
);

// POST /assets/bulk - Bulk create assets
router.post('/bulk',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    const { assets } = req.body;

    if (!Array.isArray(assets) || assets.length === 0) {
      return sendError(res, 'Assets array is required and must not be empty', 400);
    }

    const pool = await connectDB();
    const createdAssets = [];
    const errors = [];

    // Check for duplicate serial numbers in request
    const serialNumbers = assets.map(a => a.serial_number).filter(Boolean);
    const duplicatesInRequest = serialNumbers.filter((item, index) => serialNumbers.indexOf(item) !== index);

    if (duplicatesInRequest.length > 0) {
      return sendError(res, `Duplicate serial numbers in request: ${duplicatesInRequest.join(', ')}`, 400);
    }

    // Check for existing serial numbers in database
    if (serialNumbers.length > 0) {
      
      const request = pool.request();
      serialNumbers.forEach((sn, i) => request.input(`serial${i}`, sql.VarChar(100), sn));
      const existingResult = await request.query(`
        SELECT serial_number
        FROM assets
        WHERE serial_number IN (${serialNumbers.map((_, i) => `@serial${i}`).join(',')})
      `);

      if (existingResult.recordset.length > 0) {
        const existing = existingResult.recordset.map(r => r.serial_number);
        return sendError(res, `Serial numbers already exist: ${existing.join(', ')}`, 409);
      }
    }

    // Create assets
    for (const asset of assets) {
      try {
        const {
          serial_number,
          product_id,
          ip_address,
          hostname,
          status = 'available',
          condition_status = 'good',
          purchase_date,
          warranty_start_date,
          warranty_end_date,
          eol_date,
          eos_date,
          purchase_cost,
          notes,
          // Component hierarchy fields
          asset_type = 'standalone',
          parent_serial_number, // CHANGED: from parent_asset_tag to parent_serial_number
          installation_notes,
          // Software fields (from Additional Software sheet)
          additional_software = []
        } = asset;

        if (!serial_number) {
          errors.push({ asset, error: 'Serial number is required' });
          continue;
        }

        if (!product_id) {
          errors.push({ asset, error: 'Product ID is required' });
          continue;
        }

        // Validate component requirements
        // Note: Components can exist without a parent (spare/stock components)
        // Parent is only required if the component status indicates it's installed

        if (asset_type === 'component' && asset.assigned_to) {
          errors.push({ asset, error: 'Components cannot be assigned to users' });
          continue;
        }

        // Resolve parent_serial_number to parent_asset_id if provided
        let parentAssetId = null;
        if (parent_serial_number) {
          const parentResult = await pool.request()
            .input('serialNumber', sql.VarChar(100), parent_serial_number)
            .query('SELECT id, asset_type FROM assets WHERE serial_number = @serialNumber AND is_active = 1');

          if (parentResult.recordset.length === 0) {
            errors.push({ asset, error: `Parent asset not found with serial number: ${parent_serial_number}` });
            continue;
          }

          const parentAsset = parentResult.recordset[0];
          if (parentAsset.asset_type === 'component') {
            errors.push({ asset, error: 'Cannot install component into another component' });
            continue;
          }

          parentAssetId = parentAsset.id;
        }

        // Get product name for asset_tag generation
        const productResult = await pool.request()
          .input('productId', sql.UniqueIdentifier, product_id)
          .query('SELECT name FROM products WHERE id = @productId');

        if (productResult.recordset.length === 0) {
          errors.push({ asset, error: 'Product not found' });
          continue;
        }

        const productName = productResult.recordset[0].name;

        // Auto-generate asset_tag from product name
        const assetTag = await generateUniqueAssetTag(productName, product_id);

        // Get location from assigned user if asset has assigned_to
        let userLocationId = null;
        if (asset.assigned_to) {
          const userResult = await pool.request()
            .input('userId', sql.UniqueIdentifier, asset.assigned_to)
            .query('SELECT location_id FROM USER_MASTER WHERE user_id = @userId');
          if (userResult.recordset.length > 0) {
            userLocationId = userResult.recordset[0].location_id;
          }
        }

        console.log('userLocationId =', userLocationId);
console.log('department_id =', asset.department_id);

        
        // Generate unique tag_no
        const tagNo = await generateUniqueTagNo(assetTag, userLocationId);

        // Generate asset ID upfront for validation
        const assetId = uuidv4();

        // Validate component installation if it's a component
        if (asset_type === 'component' && parentAssetId) {
          const validationResult = await pool.request()
            .input('component_id', sql.UniqueIdentifier, assetId)
            .input('parent_id', sql.UniqueIdentifier, parentAssetId)
            .output('is_valid', sql.Bit)
            .output('error_message', sql.VarChar(500))
            .execute('sp_validate_component_installation');

          if (!validationResult.output.is_valid) {
            errors.push({ asset, error: validationResult.output.error_message });
            continue;
          }
        }

        // Determine final status for components
        // Components with parent = 'in_use', spare components without parent = respect user selection
        const finalStatus = (asset_type === 'component' && parentAssetId) ? 'in_use' : status;

        const request = pool.request()
          .input('id', sql.UniqueIdentifier, assetId)
          .input('assetTag', sql.VarChar(50), assetTag)
          .input('tagNo', sql.VarChar(100), tagNo)
          .input('serialNumber', sql.VarChar(100), serial_number)
          .input('ipAddress', sql.VarChar(45), ip_address || null)
          .input('hostname', sql.VarChar(255), hostname || null)
          .input('productId', sql.UniqueIdentifier, product_id)
          .input('assignedTo', sql.UniqueIdentifier, asset.assigned_to || null)
          .input('status', sql.VarChar(20), finalStatus)
          .input('conditionStatus', sql.VarChar(20), condition_status)
          .input('purchaseDate', sql.Date, purchase_date || null)
          .input('warrantyStartDate', sql.Date, warranty_start_date || null)
          .input('warrantyEndDate', sql.Date, warranty_end_date || null)
          .input('eolDate', sql.Date, eol_date || null)
          .input('eosDate', sql.Date, eos_date || null)
          .input('purchaseCost', sql.Decimal(10, 2), purchase_cost || null)
          .input('notes', sql.Text, notes || null)
          .input('isActive', sql.Bit, true)
          .input('assetType', sql.VarChar(20), asset_type)
          .input('parentAssetId', sql.UniqueIdentifier, parentAssetId)
          .input('installationDate', sql.DateTime, asset_type === 'component' ? new Date() : null)
          .input('installationNotes', sql.Text, installation_notes || null)
          .input('locationId', sql.UniqueIdentifier, null)
          .input('departmentId', sql.UniqueIdentifier, null)
         

        await request.query(`
          INSERT INTO assets (
            id, asset_tag, tag_no, serial_number, product_id, assigned_to, ip_address, hostname, status, condition_status,
            purchase_date, warranty_start_date, warranty_end_date, eol_date, eos_date,
            purchase_cost, notes, is_active,
            asset_type, parent_asset_id, installation_date, installation_notes,
            created_at, updated_at, location_id, department_id
          )
          VALUES (
            @id, @assetTag, @tagNo, @serialNumber, @productId, @assignedTo, @ipAddress, @hostname, @status, @conditionStatus,
            @purchaseDate, @warrantyStartDate, @warrantyEndDate, @eolDate, @eosDate,
            @purchaseCost, @notes, @isActive,
            @assetType, @parentAssetId, @installationDate, @installationNotes,
            GETUTCDATE(), GETUTCDATE(), @locationId, @departmentId
          )
        `);

        // Install additional software (from Additional Software sheet)
        for (const software of additional_software) {
          if (software.software_name) {
            const softwareProductId = await findSoftwareProductByName(pool, software.software_name);
            if (softwareProductId) {
              await installSoftware(
                pool,
                assetId,
                softwareProductId,
                software.software_type || 'application',
                software.license_key,
                software.license_type || 'retail',
                software.activation_date,
                software.expiration_date,
                software.notes
              );
            }
          }
        }

        createdAssets.push({ id: assetId, asset_tag: assetTag, serial_number });
      } catch (error) {
        console.error('Error creating asset:', error);
        errors.push({ asset, error: error.message });
      }
    }

    sendSuccess(res, {
      created: createdAssets.length,
      assets: createdAssets,
      errors: errors.length > 0 ? errors : undefined
    }, `Successfully created ${createdAssets.length} asset(s)`);
  })
);

// POST /assets - Create new asset
router.post('/',
  requireDynamicPermission(),
  validateBody(validators.asset.create),
  asyncHandler(async (req, res) => {
    const {
      asset_tag,
      serial_number,
      product_id,
      assigned_to,
      user_info,
      ip_address,
      hostname,
      status = 'available',
      condition_status = 'good',
      importance = 'medium',
      purchase_date,
      warranty_end_date,
      warranty_start_date,
      eol_date,
      eos_date,
      purchase_cost,
      vendor_id,
      invoice_number,
      notes,
      is_active = true,
      // Component hierarchy fields
      asset_type = 'standalone',
      parent_asset_id,
      installation_notes,
      installed_by,
      // Software installations
      software_installations = [],
       location_id,
      department_id
    } = req.body;

    const pool = await connectDB();

    // Validate component-specific rules
    if (asset_type === 'component') {
      // Note: parent_asset_id is optional - components can be spare/stock without a parent
      // Parent is only required when installing the component
      if (assigned_to) {
        return sendError(res, 'Components cannot be assigned to users', 400);
      }
    }

    // Validate non-component cannot have parent
    if (asset_type !== 'component' && parent_asset_id) {
      return sendError(res, 'Only components can have a parent asset', 400);
    }

    // Check if serial number already exists
    if (serial_number) {
      const serialResult = await pool.request()
        .input('serialNumber', sql.VarChar(100), serial_number.trim())
        .query('SELECT id FROM assets WHERE serial_number = @serialNumber');

      if (serialResult.recordset.length > 0) {
        return sendConflict(res, 'Serial number already exists');
      }
    }

    // Verify that referenced entities exist and get product name for asset_tag generation
    const referencesResult = await pool.request()
      .input('productId', sql.UniqueIdentifier, product_id)
      .input('assignedTo', sql.UniqueIdentifier, assigned_to)
      .query(`
        SELECT
          (SELECT COUNT(*) FROM products WHERE id = @productId AND is_active = 1) as product_exists,
          (SELECT name FROM products WHERE id = @productId AND is_active = 1) as product_name,
          (SELECT COUNT(*) FROM USER_MASTER WHERE user_id = @assignedTo AND is_active = 1) as user_exists
      `);

    const refs = referencesResult.recordset[0];

    if (refs.product_exists === 0) {
      return sendNotFound(res, 'Product not found or inactive');
    }

    if (assigned_to && refs.user_exists === 0) {
      return sendNotFound(res, 'User not found or inactive');
    }

    // Auto-generate asset_tag if not provided
    const finalAssetTag = asset_tag && asset_tag.trim()
      ? asset_tag.trim()
      : await generateUniqueAssetTag(refs.product_name, product_id);

    // Validate status logic
    if (status === 'assigned' && !assigned_to) {
      return sendError(res, 'Assigned user is required when status is "assigned"', 400);
    }

    if (assigned_to && status === 'available') {
      return sendError(res, 'Status cannot be "available" when user is assigned', 400);
    }

    // Check for duplicate category/subcategory assignment if assigning during creation
    if (assigned_to && asset_type !== 'component') {
      // Get product category info
      const productCategoryResult = await pool.request()
        .input('productId', sql.UniqueIdentifier, product_id)
        .query(`
          SELECT p.category_id, p.subcategory_id, c.name as category_name, sc.name as subcategory_name
          FROM products p
          LEFT JOIN categories c ON p.category_id = c.id
          LEFT JOIN categories sc ON p.subcategory_id = sc.id
          WHERE p.id = @productId
        `);

      if (productCategoryResult.recordset.length > 0) {
        const productCategory = productCategoryResult.recordset[0];

        // Check if user has allow_multi_assets flag
        const userFlagResult = await pool.request()
          .input('userId', sql.UniqueIdentifier, assigned_to)
          .query('SELECT allow_multi_assets FROM USER_MASTER WHERE user_id = @userId');

        const allowMultiAssets = userFlagResult.recordset[0]?.allow_multi_assets || false;

        if (!allowMultiAssets) {
          const duplicateCheckRequest = pool.request()
            .input('userId', sql.UniqueIdentifier, assigned_to)
            .input('categoryId', sql.UniqueIdentifier, productCategory.category_id);

          let duplicateQuery = `
            SELECT a.id, a.asset_tag, p.name as product_name, c.name as category_name, sc.name as subcategory_name
            FROM assets a
            INNER JOIN products p ON a.product_id = p.id
            LEFT JOIN categories c ON p.category_id = c.id
            LEFT JOIN categories sc ON p.subcategory_id = sc.id
            WHERE a.assigned_to = @userId
              AND a.is_active = 1
              AND p.category_id = @categoryId
          `;

          if (productCategory.subcategory_id) {
            duplicateCheckRequest.input('subcategoryId', sql.UniqueIdentifier, productCategory.subcategory_id);
            duplicateQuery += ' AND p.subcategory_id = @subcategoryId';
          } else {
            duplicateQuery += ' AND p.subcategory_id IS NULL';
          }

          const duplicateResult = await duplicateCheckRequest.query(duplicateQuery);

          if (duplicateResult.recordset.length > 0) {
            const existingAsset = duplicateResult.recordset[0];
            const categoryType = productCategory.subcategory_name
              ? `${productCategory.category_name} > ${productCategory.subcategory_name}`
              : productCategory.category_name;

            return sendConflict(res,
              `User already has an asset of type "${categoryType}". ` +
              `Existing asset: ${existingAsset.asset_tag} (${existingAsset.product_name}). ` +
              `Enable "Allow Multiple Assets" flag on user profile to assign multiple assets of the same type.`
            );
          }
        }
      }
    }

    // Generate unique tag_no - get location from assigned user if available
    let userLocationId = null;
    if (assigned_to) {
      const userResult = await pool.request()
        .input('userId', sql.UniqueIdentifier, assigned_to)
        .query('SELECT location_id FROM USER_MASTER WHERE user_id = @userId');
      if (userResult.recordset.length > 0) {
        userLocationId = userResult.recordset[0].location_id;
      }
    }
    const tagNo = await generateUniqueTagNo(finalAssetTag, userLocationId);

    // Generate asset ID upfront
    const assetId = uuidv4();


    const activityActor = await getAssetActivityUser(pool, req);

    // Validate component installation if it's a component
    if (asset_type === 'component' && parent_asset_id) {
      const validationResult = await pool.request()
        .input('component_id', sql.UniqueIdentifier, assetId)
        .input('parent_id', sql.UniqueIdentifier, parent_asset_id)
        .output('is_valid', sql.Bit)
        .output('error_message', sql.VarChar(500))
        .execute('sp_validate_component_installation');

      if (!validationResult.output.is_valid) {
        return sendError(res, validationResult.output.error_message, 400);
      }
    }

    // Determine final status for components
    // Components with parent = 'in_use', spare components without parent = respect user selection
    const finalStatus = (asset_type === 'component' && parent_asset_id) ? 'in_use' : status;
    // const performedBy = installed_by || req.user?.user_id;
    // // const createdBy = req.user?.user_id || null;
    // const createdBy = req.user?.user_id || req.user?.id || null;

    const performedBy = installed_by || req.user?.user_id;

    const createdBy = activityActor.user_id;

    console.log('Asset audit - authenticated user:', req.user);
    console.log('Asset audit - createdBy:', createdBy);
    
    // Get default vendor (PoleStar) if not provided
    let finalVendorId = vendor_id;
    if (!finalVendorId) {
      const defaultVendorResult = await pool.request()
        .query("SELECT id FROM vendors WHERE code = 'POLESTAR' AND is_active = 1");
      if (defaultVendorResult.recordset.length > 0) {
        finalVendorId = defaultVendorResult.recordset[0].id;
      }
    }

    const activityEntry = createAssetActivityEntry(
  'ASSET_CREATED',
  activityActor,
  {
    asset_tag: {
      old: null,
      new: finalAssetTag
    },
    serial_number: {
      old: null,
      new: serial_number || null
    },
    product_id: {
      old: null,
      new: product_id
    },
    assigned_to: {
      old: null,
      new: assigned_to || null
    },
    status: {
      old: null,
      new: finalStatus
    },
    condition_status: {
      old: null,
      new: condition_status
    },
    department_id: {
      old: null,
      new: department_id || null
    },
    location_id: {
      old: null,
      new: location_id || null
    }
  }
);

    const result = await pool.request()
      .input('activityEntry', sql.NVarChar(sql.MAX), JSON.stringify(activityEntry))
      .input('id', sql.UniqueIdentifier, assetId)
      .input('createdBy', sql.UniqueIdentifier, createdBy)
      .input('assetTag', sql.VarChar(50), finalAssetTag)
      .input('tagNo', sql.VarChar(100), tagNo)
      .input('serialNumber', sql.VarChar(100), serial_number ? serial_number.trim() : null)
      .input('ipAddress', sql.VarChar(45), ip_address || null)
      .input('hostname', sql.VarChar(255), hostname || null) 
      .input('productId', sql.UniqueIdentifier, product_id)
      .input('assignedTo', sql.UniqueIdentifier, assigned_to)
      .input('userInfo', sql.NVarChar(20), user_info || null)
      .input('status', sql.VarChar(20), finalStatus)
      .input('conditionStatus', sql.VarChar(20), condition_status)
      .input('importance', sql.VarChar(20), importance)
      .input('purchaseDate', sql.Date, purchase_date)
      .input('warrantyEndDate', sql.Date, warranty_end_date)
      .input('warrantyStartDate', sql.Date, warranty_start_date)
      .input('eolDate', sql.Date, eol_date)
      .input('eosDate', sql.Date, eos_date)
      .input('purchaseCost', sql.Decimal(10, 2), purchase_cost)
      .input('vendorId', sql.UniqueIdentifier, finalVendorId)
      .input('invoiceNumber', sql.VarChar(100), invoice_number)
      .input('notes', sql.NVarChar(sql.MAX), notes)
      .input('isActive', sql.Bit, is_active)
      .input('assetType', sql.VarChar(20), asset_type)
      .input('parentAssetId', sql.UniqueIdentifier, parent_asset_id)
      .input('installationDate', sql.DateTime, asset_type === 'component' ? new Date() : null)
      .input('installationNotes', sql.Text, installation_notes)
      .input('installedBy', sql.UniqueIdentifier, performedBy)
      .input('locationId', sql.UniqueIdentifier, location_id || null)
      .input('departmentId', sql.UniqueIdentifier, department_id || null)
      
      .query(`
        INSERT INTO assets (
          id, asset_tag, tag_no, serial_number, product_id, assigned_to, user_info, ip_address, hostname, status, condition_status, importance,
          purchase_date, warranty_end_date, warranty_start_date, eol_date, eos_date,
          purchase_cost, vendor_id, invoice_number, notes, is_active,
          asset_type, parent_asset_id, installation_date, installation_notes, installed_by,
          created_at, updated_at, created_by, location_id, department_id, activity_history
        )
        VALUES (
          @id, @assetTag, @tagNo, @serialNumber, @productId, @assignedTo, @userInfo, @ipAddress, @hostname, @status, @conditionStatus, @importance,
          @purchaseDate, @warrantyEndDate, @warrantyStartDate, @eolDate, @eosDate,
          @purchaseCost, @vendorId, @invoiceNumber, @notes, @isActive,
          @assetType, @parentAssetId, @installationDate, @installationNotes, @installedBy,
          GETUTCDATE(), GETUTCDATE(), @createdBy, @locationId, @departmentId, CONCAT('[', @activityEntry, ']')
        );

        SELECT
          a.id, a.asset_tag, a.serial_number, a.status, a.condition_status, a.importance, a.purchase_date, a.warranty_end_date,
          a.purchase_cost, a.vendor_id, a.invoice_number, a.notes, a.asset_type, a.parent_asset_id, a.installation_date,
          a.installation_notes, a.user_info, a.created_at, a.updated_at,
          p.name as product_name, p.model as product_model,
          l.name as location_name,
          u.first_name + ' ' + u.last_name as assigned_user_name, u.email as assigned_user_email,
          c.name as category_name,
          o.name as oem_name,
          v.name as vendor_name, v.code as vendor_code,
          parent.asset_tag as parent_asset_tag,
          installer.first_name + ' ' + installer.last_name as installed_by_name
        FROM assets a
        INNER JOIN products p ON a.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN oems o ON p.oem_id = o.id
        LEFT JOIN vendors v ON a.vendor_id = v.id
        LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
        LEFT JOIN locations l ON a.location_id = l.id
        LEFT JOIN assets parent ON a.parent_asset_id = parent.id
        LEFT JOIN USER_MASTER installer ON a.installed_by = installer.user_id
        WHERE a.id = @id;
      `);

    // Install software if provided
    if (software_installations && software_installations.length > 0) {
      for (const software of software_installations) {
        if (!software.software_product_id) {
          console.warn('Skipping software installation: missing software_product_id');
          continue;
        }

        try {
          let licenseKey = software.license_key || null;
          let assignedKeyId = null;

          // If a license pool is selected, try to get a license key from the pool
          if (software.license_id) {
            // First, get the license pool details to check the license type
            const licenseResult = await pool.request()
              .input('licenseId', sql.UniqueIdentifier, software.license_id)
              .query(`
                SELECT license_type, license_key as master_key
                FROM software_licenses
                WHERE id = @licenseId AND is_active = 1
              `);

            if (licenseResult.recordset.length > 0) {
              const licensePool = licenseResult.recordset[0];

              // For site/volume/concurrent licenses, use the master key
              if (['site', 'volume', 'concurrent'].includes(licensePool.license_type)) {
                licenseKey = licensePool.master_key;
              } else {
                // For per_user/per_device licenses, get the next available key from the pool
                const keyResult = await pool.request()
                  .input('licenseId', sql.UniqueIdentifier, software.license_id)
                  .query(`
                    SELECT TOP 1 id, license_key
                    FROM software_license_keys
                    WHERE license_id = @licenseId AND is_allocated = 0 AND is_active = 1
                    ORDER BY created_at
                  `);

                if (keyResult.recordset.length > 0) {
                  licenseKey = keyResult.recordset[0].license_key;
                  assignedKeyId = keyResult.recordset[0].id;

                  // Mark the key as allocated
                  await pool.request()
                    .input('keyId', sql.UniqueIdentifier, assignedKeyId)
                    .input('assetId', sql.UniqueIdentifier, assetId)
                    .query(`
                      UPDATE software_license_keys
                      SET is_allocated = 1, allocated_to_asset_id = @assetId, allocated_at = GETUTCDATE(), updated_at = GETUTCDATE()
                      WHERE id = @keyId
                    `);
                }
              }
            }
          }

          await pool.request()
            .input('id', sql.UniqueIdentifier, uuidv4())
            .input('assetId', sql.UniqueIdentifier, assetId)
            .input('softwareProductId', sql.UniqueIdentifier, software.software_product_id)
            .input('softwareType', sql.VarChar(50), software.software_type || 'application')
            .input('licenseKey', sql.NVarChar(500), licenseKey)
            .input('activationDate', sql.Date, software.installation_date || null)
            .input('installedBy', sql.UniqueIdentifier, req.user.user_id)
            .input('installationMethod', sql.VarChar(50), 'manual')
            .input('notes', sql.Text, software.notes || null)
            .input('licenseId', sql.UniqueIdentifier, software.license_id || null)
            .query(`
              INSERT INTO asset_software_installations (
                id, asset_id, software_product_id, software_type,
                license_key, activation_date,
                installed_by, installation_method, notes, license_id,
                installation_date, created_at, updated_at
              ) VALUES (
                @id, @assetId, @softwareProductId, @softwareType,
                @licenseKey, @activationDate,
                @installedBy, @installationMethod, @notes, @licenseId,
                GETUTCDATE(), GETUTCDATE(), GETUTCDATE()
              )
            `);

          console.log(`Installed software: ${software.software_product_id} on asset ${assetId}${licenseKey ? ' with license key' : ''}`);
        } catch (error) {
          console.error('Error installing software:', error);
          // Continue with other software installations even if one fails
        }
      }
    }

    sendCreated(res, result.recordset[0], 'Asset created successfully');
  })
);

// PUT /assets/:id - Update asset
router.put('/:id',
  requireDynamicPermission(),
    // Restrict Engineer to department_id only
  (req, res, next) => {
    const role = String(req.oauth?.user?.role || req.user?.role || '')
      .trim()
      .toLowerCase()

    // Coordinator cannot edit assets
    if (role === 'coordinator') {
      return sendError(
        res,
        'Coordinators are not allowed to edit assets',
        403
      )
    }

    // if (role === 'engineer') {
    //   const allowedFields = ['department_id']
    //   const receivedFields = Object.keys(req.body || {})

    //   const invalidFields = receivedFields.filter(
    //     field => !allowedFields.includes(field)
    //   )

    //   if (
    //     invalidFields.length > 0 ||
    //     !Object.prototype.hasOwnProperty.call(
    //       req.body,
    //       'department_id'
    //     )
    //   ) {
    //     return sendError(
    //       res,
    //       'Engineers can update only the Department field',
    //       403
    //     )
    //   }
    // }

  if (role === 'engineer') {
  const allowedFields = ['department_id', 'user_info']
  const receivedFields = Object.keys(req.body || {})

  const invalidFields = receivedFields.filter(
    field => !allowedFields.includes(field)
  )

  const hasDepartment = Object.prototype.hasOwnProperty.call(
    req.body, 'department_id'
  )

  const hasUserInfo = Object.prototype.hasOwnProperty.call(
    req.body, 'user_info'
  )

  if (
    invalidFields.length > 0 ||
    (hasDepartment && hasUserInfo) ||
    (!hasDepartment && !hasUserInfo)
  ) {
    return sendError(
      res,
      'Engineers can update only Department or User Info, one at a time',
      403
    )
  }
}

    next()
  },
  validateUUID('id'),
  validateBody(validators.asset.update),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const {
      asset_tag,
      serial_number,
      product_id,
      ip_address,
      hostname,
      assigned_to,
      user_info,
      status,
      condition_status,
      importance,
      purchase_date,
      warranty_start_date,
      warranty_end_date,
      eol_date,
      eos_date,
      purchase_cost,
      vendor_id,
      invoice_number,
      notes,
      is_active,
      // Component hierarchy fields
      asset_type,
      parent_asset_id,
      installation_notes,
      installed_by,
      // Software installations
      software_installations,
      location_id,
      department_id
    } = req.body;

    const pool = await connectDB();

    // Check if asset exists and get current children count
    const existingResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        SELECT
          a.*,
          (SELECT COUNT(*) FROM assets WHERE parent_asset_id = a.id AND is_active = 1 AND removal_date IS NULL) as children_count
        FROM assets a
        WHERE a.id = @id AND a.is_active = 1
      `);

    if (existingResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const existingAsset = existingResult.recordset[0];

    const activityActor = await getAssetActivityUser(pool, req);

const activityFields = [
  'asset_tag',
  'serial_number',
  'ip_address',
  'hostname',
  'product_id',
  'assigned_to',
  'user_info',
  'location_id',
  'department_id',
  'status',
  'condition_status',
  'importance',
  'purchase_date',
  'warranty_start_date',
  'warranty_end_date',
  'eol_date',
  'eos_date',
  'purchase_cost',
  'vendor_id',
  'invoice_number',
  'notes',
  'is_active',
  'asset_type',
  'parent_asset_id',
  'installation_notes',
  'installed_by'
];

const activityChanges = {};

for (const field of activityFields) {
  if (!Object.prototype.hasOwnProperty.call(req.body, field)) {
    continue;
  }

  const oldValue = existingAsset[field] ?? null;
  const newValue = req.body[field] ?? null;

  const normalizeValue = (value) => {
    if (value instanceof Date) {
      return value.toISOString().slice(0, 10);
    }

    return String(value ?? '').trim();
  };

  if (normalizeValue(oldValue) !== normalizeValue(newValue)) {
    activityChanges[field] = {
      old: oldValue,
      new: newValue
    };
  }
}


    // Capture assigned user's details when an Engineer changes department
if (
  activityChanges.department_id &&
  String(activityActor.user_role || '').toLowerCase() === 'engineer'
) {
  let assignedUserSnapshot = {
    user_name: 'Unassigned',
    employee_id: null
  };

  if (existingAsset.assigned_to) {
    const assignedUserResult = await pool.request()
      .input(
        'assignedTo',
        sql.UniqueIdentifier,
        existingAsset.assigned_to
      )
      .query(`
        SELECT
          first_name,
          last_name,
          employee_id
        FROM USER_MASTER
        WHERE user_id = @assignedTo
      `);

    if (assignedUserResult.recordset.length > 0) {
      const assignedUser = assignedUserResult.recordset[0];

      // assignedUserSnapshot = {
      //   user_name: `${assignedUser.first_name || ''} ${assignedUser.last_name || ''}`.trim(),
      //   employee_id: assignedUser.employee_id || null
      // };

      assignedUserSnapshot = {
  user_id: existingAsset.assigned_to,
  user_name: `${assignedUser.first_name || ''} ${assignedUser.last_name || ''}`.trim() || 'N/A',
  employee_id: assignedUser.employee_id || 'N/A'
};
    }
  }

  activityChanges.assigned_user = assignedUserSnapshot;
}

    // Validate component hierarchy changes
    // if (asset_type !== undefined) {
    //   // Prevent changing asset_type if asset has children installed
    //   if (existingAsset.children_count > 0 && asset_type !== 'parent') {
    //     return sendError(res, 'Cannot change asset type - this asset has installed components. Remove all components first.', 400);
    //   }

    //   // Validate component-specific rules
    //   if (asset_type === 'component') {
    //     // Note: parent_asset_id is optional - components can be spare/stock without a parent
    //     // Parent is only required when installing the component
    //     if (assigned_to !== undefined && assigned_to !== null) {
    //       return sendError(res, 'Components cannot be assigned to users', 400);
    //     }
    //   }

    //   // Validate non-component cannot have parent
    //   if (asset_type !== 'component') {
    //     if (parent_asset_id !== undefined && parent_asset_id !== null) {
    //       return sendError(res, 'Only components can have a parent asset', 400);
    //     }
    //   }
    // }


    // Validate component hierarchy changes
if (asset_type !== undefined) {

  // Prevent ONLY actual asset type changes
  // when installed components exist.
  if (
    existingAsset.children_count > 0 &&
    asset_type !== existingAsset.asset_type
  ) {
    return sendError(
      res,
      'Cannot change asset type - this asset has installed components.',
      400
    );
  }

  // Validate component-specific rules
  if (asset_type === 'component') {
    if (assigned_to !== undefined && assigned_to !== null) {
      return sendError(
        res,
        'Components cannot be assigned to users',
        400
      );
    }
  }

  // Validate non-component cannot have parent
  if (
    asset_type !== 'component' &&
    parent_asset_id !== undefined &&
    parent_asset_id !== null
  ) {
    return sendError(
      res,
      'Only components can have a parent asset',
      400
    );
  }
}

    // Validate parent_asset_id change if asset is already a component
    if (parent_asset_id !== undefined && existingAsset.asset_type === 'component') {
      // Changing parent for an existing component - validate using stored procedure
      if (parent_asset_id !== existingAsset.parent_asset_id) {
        const validationResult = await pool.request()
          .input('component_id', sql.UniqueIdentifier, id)
          .input('parent_id', sql.UniqueIdentifier, parent_asset_id)
          .output('is_valid', sql.Bit)
          .output('error_message', sql.VarChar(500))
          .execute('sp_validate_component_installation');

        if (!validationResult.output.is_valid) {
          return sendError(res, validationResult.output.error_message, 400);
        }
      }
    }

    // Check for asset tag conflict if being updated
    if (asset_tag && asset_tag.trim() !== existingAsset.asset_tag) {
      const conflictResult = await pool.request()
        .input('assetTag', sql.VarChar(50), asset_tag.trim())
        .input('id', sql.UniqueIdentifier, id)
        .query('SELECT id FROM assets WHERE asset_tag = @assetTag AND id != @id');

      if (conflictResult.recordset.length > 0) {
        return sendConflict(res, 'Asset tag already exists');
      }
    }

    // Check for serial number conflict if being updated
    if (serial_number && serial_number.trim() !== existingAsset.serial_number) {
      const serialConflictResult = await pool.request()
        .input('serialNumber', sql.VarChar(100), serial_number.trim())
        .input('id', sql.UniqueIdentifier, id)
        .query('SELECT id FROM assets WHERE serial_number = @serialNumber AND id != @id');

      if (serialConflictResult.recordset.length > 0) {
        return sendConflict(res, 'Serial number already exists');
      }
    }

    // Verify that referenced entities exist (if being updated)
    if (product_id || assigned_to) {
      const referencesRequest = pool.request();

      let referencesQuery = 'SELECT ';
      const checks = [];

      if (product_id) {
        checks.push('(SELECT COUNT(*) FROM products WHERE id = @productId AND is_active = 1) as product_exists');
        referencesRequest.input('productId', sql.UniqueIdentifier, product_id);
      }
      if (assigned_to) {
        checks.push('(SELECT COUNT(*) FROM USER_MASTER WHERE user_id = @assignedTo AND is_active = 1) as user_exists');
        referencesRequest.input('assignedTo', sql.UniqueIdentifier, assigned_to);
      }

     

      referencesQuery += checks.join(', ');

      const referencesResult = await referencesRequest.query(referencesQuery);
      const refs = referencesResult.recordset[0];

      if (product_id && refs.product_exists === 0) {
        return sendNotFound(res, 'Product not found or inactive');
      }
      if (assigned_to && refs.user_exists === 0) {
        return sendNotFound(res, 'User not found or inactive');
      }
    }

    // Validate status logic
    const finalStatus = status || existingAsset.status;
    const finalAssignedTo = assigned_to !== undefined ? assigned_to : existingAsset.assigned_to;

    if (finalStatus === 'assigned' && !finalAssignedTo) {
      return sendError(res, 'Assigned user is required when status is "assigned"', 400);
    }

    if (finalAssignedTo && finalStatus === 'available') {
      return sendError(res, 'Status cannot be "available" when user is assigned', 400);
    }

    // Build update query dynamically
    const updateFields = [];
    const updateRequest = pool.request().input('id', sql.UniqueIdentifier, id);

    if (asset_tag !== undefined) {
      updateFields.push('asset_tag = @assetTag');
      updateRequest.input('assetTag', sql.VarChar(50), asset_tag.trim());
    }
    if (serial_number !== undefined) {
      updateFields.push('serial_number = @serialNumber');
      updateRequest.input('serialNumber', sql.VarChar(100), serial_number ? serial_number.trim() : null);
    }
     if (ip_address !== undefined) {
        updateFields.push('ip_address = @ipAddress');
        updateRequest.input(
          'ipAddress',
          sql.VarChar(45),
          ip_address ? ip_address.trim() : null
        );
      }


      if (hostname !== undefined) {
        updateFields.push('hostname = @hostname');
        updateRequest.input(
          'hostname',
          sql.VarChar(255),
          hostname ? hostname.trim() : null
        );
      }
    if (product_id !== undefined) {
      updateFields.push('product_id = @productId');
      updateRequest.input('productId', sql.UniqueIdentifier, product_id);
    }
    if (assigned_to !== undefined) {
      updateFields.push('assigned_to = @assignedTo');
      updateRequest.input('assignedTo', sql.UniqueIdentifier, assigned_to);
    }
        if (location_id !== undefined) {
        updateFields.push('location_id = @locationId');
        updateRequest.input('locationId', sql.UniqueIdentifier, location_id);
      }

      if (department_id !== undefined) {
        updateFields.push('department_id = @departmentId');
        updateRequest.input('departmentId', sql.UniqueIdentifier, department_id);
      }

    if (user_info !== undefined) {
  updateFields.push('user_info = @userInfo');
  updateRequest.input(
    'userInfo',
    sql.NVarChar(20),
    user_info || null
  );
}
    

    if (status !== undefined) {
      updateFields.push('status = @status');
      updateRequest.input('status', sql.VarChar(20), status);
    }
    if (condition_status !== undefined) {
      updateFields.push('condition_status = @conditionStatus');
      updateRequest.input('conditionStatus', sql.VarChar(20), condition_status);
    }
    if (importance !== undefined) {
      updateFields.push('importance = @importance');
      updateRequest.input('importance', sql.VarChar(20), importance);
    }
    if (purchase_date !== undefined) {
      updateFields.push('purchase_date = @purchaseDate');
      updateRequest.input('purchaseDate', sql.Date, purchase_date);
    }
    if (warranty_start_date !== undefined) {
      updateFields.push('warranty_start_date = @warrantyStartDate');
      updateRequest.input('warrantyStartDate', sql.Date, warranty_start_date);
    }
    if (warranty_end_date !== undefined) {
      updateFields.push('warranty_end_date = @warrantyEndDate');
      updateRequest.input('warrantyEndDate', sql.Date, warranty_end_date);
    }
    if (eol_date !== undefined) {
      updateFields.push('eol_date = @eolDate');
      updateRequest.input('eolDate', sql.Date, eol_date);
    }
    if (eos_date !== undefined) {
      updateFields.push('eos_date = @eosDate');
      updateRequest.input('eosDate', sql.Date, eos_date);
    }
    if (purchase_cost !== undefined) {
      updateFields.push('purchase_cost = @purchaseCost');
      updateRequest.input('purchaseCost', sql.Decimal(10, 2), purchase_cost);
    }
    if (vendor_id !== undefined) {
      updateFields.push('vendor_id = @vendorId');
      updateRequest.input('vendorId', sql.UniqueIdentifier, vendor_id);
    }
    if (invoice_number !== undefined) {
      updateFields.push('invoice_number = @invoiceNumber');
      updateRequest.input('invoiceNumber', sql.VarChar(100), invoice_number);
    }
    if (notes !== undefined) {
      updateFields.push('notes = @notes');
      updateRequest.input('notes', sql.NVarChar(sql.MAX), notes);
    }
    if (is_active !== undefined) {
      updateFields.push('is_active = @isActive');
      updateRequest.input('isActive', sql.Bit, is_active);
    }
    // Component hierarchy fields
    if (asset_type !== undefined) {
      updateFields.push('asset_type = @assetType');
      updateRequest.input('assetType', sql.VarChar(20), asset_type);
    }
    if (parent_asset_id !== undefined) {
      updateFields.push('parent_asset_id = @parentAssetId');
      updateRequest.input('parentAssetId', sql.UniqueIdentifier, parent_asset_id);
      // If moving component to new parent, update installation_date
      if (parent_asset_id && existingAsset.asset_type === 'component') {
        updateFields.push('installation_date = GETUTCDATE()');
      }
    }
    if (installation_notes !== undefined) {
      updateFields.push('installation_notes = @installationNotes');
      updateRequest.input('installationNotes', sql.Text, installation_notes);
    }
    if (installed_by !== undefined) {
      updateFields.push('installed_by = @installedBy');
      updateRequest.input('installedBy', sql.UniqueIdentifier, installed_by);
    }

    // if (updateFields.length === 0) {
    //   return sendError(res, 'No fields to update', 400);
    // }

    // updateFields.push('updated_at = GETUTCDATE()');

    if (updateFields.length === 0) {
        return sendError(res, 'No fields to update', 400);
      }
      
      // Record the user who last edited the asset
      updateFields.push('updated_by = @updatedBy');
      
      // const updatedBy = req.user?.user_id || req.user?.id || null;
    const updatedBy = activityActor.user_id;

      console.log('Asset audit - updatedBy:', updatedBy);
      
      updateRequest.input(
        'updatedBy',
        sql.UniqueIdentifier,
        updatedBy
      );
      
      // Update the timestamp
    //   updateFields.push('updated_at = GETUTCDATE()');

    // const result = await updateRequest.query(`
    //   UPDATE assets
    //   SET ${updateFields.join(', ')}
    //   WHERE id = @id;

    //   SELECT
    //     a.id, a.asset_tag, a.serial_number, a.ip_address, a.hostname, a.status, a.condition_status, a.importance, a.purchase_date,
    //     a.warranty_start_date, a.warranty_end_date, a.eol_date, a.eos_date,
    //     a.purchase_cost, a.vendor_id as asset_vendor_id, a.invoice_number, a.notes, a.asset_type, a.parent_asset_id, a.installation_date,
    //     a.installation_notes, a.created_at, a.updated_at,
    //     a.created_by,
    //     a.updated_by,
    //     creator.first_name + ' ' + creator.last_name AS created_by_name,
    //     editor.first_name + ' ' + editor.last_name AS updated_by_name,
    //     u.location_id, a.assigned_to,
    //     p.name as product_name, p.model as product_model,
    //     l.name as location_name,
    //     u.first_name + ' ' + u.last_name as assigned_user_name, u.email as assigned_user_email,
    //     c.name as category_name,
    //     o.name as oem_name,
    //     v.name as vendor_name, v.code as vendor_code,
    //     parent.asset_tag as parent_asset_tag,
    //     installer.first_name + ' ' + installer.last_name as installed_by_name,
    //     a.location_id as location_id, a.department_id as department_id
    //   FROM assets a
    //   INNER JOIN products p ON a.product_id = p.id
    //   LEFT JOIN categories c ON p.category_id = c.id
    //   LEFT JOIN oems o ON p.oem_id = o.id
    //   LEFT JOIN vendors v ON a.vendor_id = v.id
    //   LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
    //   LEFT JOIN locations l ON a.location_id = l.id
    //   LEFT JOIN assets parent ON a.parent_asset_id = parent.id
    //   LEFT JOIN USER_MASTER installer ON a.installed_by = installer.user_id
    //   LEFT JOIN USER_MASTER creator
    //       ON a.created_by = creator.user_id
    //   LEFT JOIN USER_MASTER editor
    //       ON a.updated_by = editor.user_id
    //   WHERE a.id = @id;
    // `);

    // Add activity history if any tracked field has changed
if (Object.keys(activityChanges).length > 0) {

  const activityEntry = createAssetActivityEntry(
    'ASSET_UPDATED',
    activityActor,
    activityChanges
  );

  updateRequest.input(
    'activityEntry',
    sql.NVarChar(sql.MAX),
    JSON.stringify(activityEntry)
  );

  updateFields.push(`
    activity_history =
      CASE
        WHEN ISJSON(activity_history) = 1
             AND LEFT(LTRIM(activity_history), 1) = '['
        THEN JSON_MODIFY(
          activity_history,
          'append $',
          JSON_QUERY(@activityEntry)
        )
        ELSE CONCAT('[', @activityEntry, ']')
      END
  `);
}

// Update timestamp

updateFields.push('updated_at = GETUTCDATE()');

// Execute the dynamic asset update
// const result = await updateRequest.query(`
//   UPDATE assets
//   SET ${updateFields.join(', ')}
//   OUTPUT INSERTED.*
//   WHERE id = @id;
// `);


    
const result = await updateRequest.query(`
  DECLARE @UpdatedAssets TABLE (
    id UNIQUEIDENTIFIER
  );

  UPDATE assets
  SET ${updateFields.join(', ')}
  OUTPUT INSERTED.id INTO @UpdatedAssets (id)
  WHERE id = @id;

  SELECT a.*
  FROM assets AS a
  INNER JOIN @UpdatedAssets AS u
    ON a.id = u.id;
`);


if (!result.recordset || result.recordset.length === 0) {
  return sendNotFound(res, 'Asset not found');
}

const updatedAsset = result.recordset[0];

    // Log movement if assignment changed
    const assignmentChanged = assigned_to !== undefined && existingAsset.assigned_to !== finalAssignedTo;

    // if (assignmentChanged) {
    //   await logAssetAssignmentChange(
    //     updatedAsset,
    //     existingAsset,
    //     req.user.user_id
    //   );
    // }

    if (assignmentChanged) {
  await logAssetAssignmentChange(
    updatedAsset,
    existingAsset,
    activityActor.user_id
  );
}

    // Update software installations if provided
    if (software_installations !== undefined) {
      // First, get existing software installations with their license allocations
      const existingInstallations = await pool.request()
        .input('assetId', sql.UniqueIdentifier, id)
        .query(`
          SELECT asi.id, asi.software_product_id, asi.license_id, asi.license_key,
                 slk.id as license_key_id
          FROM asset_software_installations asi
          LEFT JOIN software_license_keys slk ON slk.allocated_to_asset_id = @assetId
                AND slk.license_id = asi.license_id AND slk.is_allocated = 1
          WHERE asi.asset_id = @assetId AND asi.is_active = 1
        `);

      // Create a map of existing installations by license_id for quick lookup
      const existingByLicenseId = {};
      for (const inst of existingInstallations.recordset) {
        if (inst.license_id) {
          existingByLicenseId[inst.license_id] = {
            license_key: inst.license_key,
            license_key_id: inst.license_key_id
          };
        }
      }

      // Determine which license_ids are being kept vs removed
      const newLicenseIds = new Set();
      if (Array.isArray(software_installations)) {
        for (const software of software_installations) {
          if (software.license_id) {
            newLicenseIds.add(software.license_id);
          }
        }
      }

      // Release license keys only for licenses that are being removed (not in new list)
      for (const inst of existingInstallations.recordset) {
        if (inst.license_id && inst.license_key_id && !newLicenseIds.has(inst.license_id)) {
          await pool.request()
            .input('keyId', sql.UniqueIdentifier, inst.license_key_id)
            .query(`
              UPDATE software_license_keys
              SET is_allocated = 0, allocated_to_asset_id = NULL, allocated_at = NULL, updated_at = GETUTCDATE()
              WHERE id = @keyId
            `);
          console.log(`Released license key for removed license: ${inst.license_id}`);
        }
      }

      // Soft delete all existing software installations
      await pool.request()
        .input('assetId', sql.UniqueIdentifier, id)
        .query('UPDATE asset_software_installations SET is_active = 0 WHERE asset_id = @assetId');

      // Insert new software installations
      if (Array.isArray(software_installations) && software_installations.length > 0) {
        for (const software of software_installations) {
          if (!software.software_product_id) continue;

          try {
            let licenseKey = software.license_key || null;
            let assignedKeyId = null;

            // If a license pool is selected, try to get a license key from the pool
            if (software.license_id) {
              // Check if we already have an allocated key for this license
              const existingAllocation = existingByLicenseId[software.license_id];

              if (existingAllocation && existingAllocation.license_key) {
                // Reuse the existing key allocation - don't allocate a new one
                licenseKey = existingAllocation.license_key;
                console.log(`Preserving existing license key for license: ${software.license_id}`);
              } else {
                // No existing allocation, get a new key from the pool
                const licenseResult = await pool.request()
                  .input('licenseId', sql.UniqueIdentifier, software.license_id)
                  .query(`
                    SELECT license_type, license_key as master_key
                    FROM software_licenses
                    WHERE id = @licenseId AND is_active = 1
                  `);

                if (licenseResult.recordset.length > 0) {
                  const licensePool = licenseResult.recordset[0];

                  // For site/volume/concurrent licenses, use the master key
                  if (['site', 'volume', 'concurrent'].includes(licensePool.license_type)) {
                    licenseKey = licensePool.master_key;
                  } else {
                    // For per_user/per_device licenses, get the next available key from the pool
                    const keyResult = await pool.request()
                      .input('licenseId', sql.UniqueIdentifier, software.license_id)
                      .query(`
                        SELECT TOP 1 id, license_key
                        FROM software_license_keys
                        WHERE license_id = @licenseId AND is_allocated = 0 AND is_active = 1
                        ORDER BY created_at
                      `);

                    if (keyResult.recordset.length > 0) {
                      licenseKey = keyResult.recordset[0].license_key;
                      assignedKeyId = keyResult.recordset[0].id;

                      // Mark the key as allocated
                      await pool.request()
                        .input('keyId', sql.UniqueIdentifier, assignedKeyId)
                        .input('assetId', sql.UniqueIdentifier, id)
                        .query(`
                          UPDATE software_license_keys
                          SET is_allocated = 1, allocated_to_asset_id = @assetId, allocated_at = GETUTCDATE(), updated_at = GETUTCDATE()
                          WHERE id = @keyId
                        `);
                    }
                  }
                }
              }
            }

            await pool.request()
              .input('id', sql.UniqueIdentifier, uuidv4())
              .input('assetId', sql.UniqueIdentifier, id)
              .input('softwareProductId', sql.UniqueIdentifier, software.software_product_id)
              .input('softwareType', sql.VarChar(50), software.software_type || 'application')
              .input('licenseKey', sql.NVarChar(500), licenseKey)
              .input('activationDate', sql.Date, software.installation_date || null)
              .input('installedBy', sql.UniqueIdentifier, req.user?.user_id)
              .input('installationMethod', sql.VarChar(50), 'manual')
              .input('notes', sql.Text, software.notes || null)
              .input('licenseId', sql.UniqueIdentifier, software.license_id || null)
              .query(`
                INSERT INTO asset_software_installations (
                  id, asset_id, software_product_id, software_type,
                  license_key, activation_date,
                  installed_by, installation_method, notes, license_id,
                  installation_date, created_at, updated_at, is_active
                ) VALUES (
                  @id, @assetId, @softwareProductId, @softwareType,
                  @licenseKey, @activationDate,
                  @installedBy, @installationMethod, @notes, @licenseId,
                  GETUTCDATE(), GETUTCDATE(), GETUTCDATE(), 1
                )
              `);

            console.log(`Updated software: ${software.software_product_id} on asset ${id}${licenseKey ? ' with license key' : ''}`);
          } catch (error) {
            console.error(`Error updating software installation:`, error.message);
            // Continue with other installations even if one fails
          }
        }
      }
    }

    sendSuccess(res, updatedAsset, 'Asset updated successfully');
  })
);

// DELETE /assets/:id - Delete asset (soft delete)
router.delete('/:id',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const pool = await connectDB();

    // Check if asset exists
    const existingResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT id, status FROM assets WHERE id = @id AND is_active = 1');

    if (existingResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = existingResult.recordset[0];

    // Check if asset is currently assigned
    if (asset.status === 'assigned') {
      return sendConflict(res, 'Cannot delete asset. It is currently assigned to a user.');
    }

    // Soft delete - mark as inactive
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        UPDATE assets
        SET is_active = 0, updated_at = GETUTCDATE(), assigned_to = NULL
        WHERE id = @id
      `);

    sendSuccess(res, null, 'Asset deleted successfully');
  })
);

// POST /assets/:id/assign - Assign asset to user
router.post('/:id/assign',
  requireDynamicPermission(),
  validateUUID('id'),
  validateBody(Joi.object({
    user_id: Joi.string().uuid().required(),
    notes: Joi.string().max(500).optional(),
    force_assign: Joi.boolean().optional().default(false)
  })),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { user_id, force_assign } = req.body;

    const pool = await connectDB();

    // Check if asset exists and is available, also get product category info and previous user's location
    const assetResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        SELECT a.id, a.asset_tag, a.status, a.assigned_to, a.asset_type, a.product_id,
               p.category_id, p.subcategory_id,
               c.name as category_name,
               sc.name as subcategory_name,
               prev_user.location_id AS previous_location_id,
              prev_user.first_name AS previous_user_first_name,
              prev_user.last_name AS previous_user_last_name,
              prev_user.employee_id AS previous_employee_id
        FROM assets a
        INNER JOIN products p ON a.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN categories sc ON p.subcategory_id = sc.id
        LEFT JOIN USER_MASTER prev_user ON a.assigned_to = prev_user.user_id
        WHERE a.id = @id AND a.is_active = 1
      `);

    if (assetResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = assetResult.recordset[0];

    // Components cannot be assigned to users - they must be installed into parent assets
    if (asset.asset_type === 'component') {
      return sendConflict(res, 'Components cannot be assigned directly to users. Components must be installed into parent assets.');
    }

    // Allow assignment if status is: available, in_use, or assigned (for reassignment)
    if (asset.status !== 'available' && asset.status !== 'in_use' && asset.status !== 'assigned') {
      return sendConflict(res, 'Asset is not available for assignment. Current status: ' + asset.status);
    }

    if (asset.assigned_to === user_id) {
      return sendConflict(res, 'Asset is already assigned to this user');
    }

    // Verify user exists and get their location and allow_multi_assets flag
    const userResult = await pool.request()
      .input('userId', sql.UniqueIdentifier, user_id)
      // .query('SELECT user_id, first_name, last_name, email, location_id, allow_multi_assets FROM USER_MASTER WHERE user_id = @userId AND is_active = 1');
    // .query('SELECT user_id, first_name, last_name, email, location_id, allow_multi_assets FROM USER_MASTER WHERE user_id = @userId AND is_active = 1');
    
.query(`
  SELECT
    user_id,
    first_name,
    last_name,
    employee_id,
    email,
    location_id,
    allow_multi_assets
  FROM USER_MASTER
  WHERE user_id = @userId
    AND is_active = 1
`);


    if (userResult.recordset.length === 0) {
      return sendNotFound(res, 'User not found or inactive');
    }

    const user = userResult.recordset[0];

    // Check for duplicate category/subcategory assignment if user doesn't have allow_multi_assets flag
    if (!user.allow_multi_assets && !force_assign) {
      const duplicateCheckRequest = pool.request()
        .input('userId', sql.UniqueIdentifier, user_id)
        .input('categoryId', sql.UniqueIdentifier, asset.category_id)
        .input('assetId', sql.UniqueIdentifier, id);

      let duplicateQuery = `
        SELECT a.id, a.asset_tag, p.name as product_name, c.name as category_name, sc.name as subcategory_name
        FROM assets a
        INNER JOIN products p ON a.product_id = p.id
        LEFT JOIN categories c ON p.category_id = c.id
        LEFT JOIN categories sc ON p.subcategory_id = sc.id
        WHERE a.assigned_to = @userId
          AND a.is_active = 1
          AND a.id != @assetId
          AND p.category_id = @categoryId
      `;

      // Handle subcategory comparison (both null or both matching)
      if (asset.subcategory_id) {
        duplicateCheckRequest.input('subcategoryId', sql.UniqueIdentifier, asset.subcategory_id);
        duplicateQuery += ' AND p.subcategory_id = @subcategoryId';
      } else {
        duplicateQuery += ' AND p.subcategory_id IS NULL';
      }

      const duplicateResult = await duplicateCheckRequest.query(duplicateQuery);

      if (duplicateResult.recordset.length > 0) {
        const existingAsset = duplicateResult.recordset[0];
        const categoryType = asset.subcategory_name
          ? `${asset.category_name} > ${asset.subcategory_name}`
          : asset.category_name;

        return sendConflict(res,
          `User already has an asset of type "${categoryType}". ` +
          `Existing asset: ${existingAsset.asset_tag} (${existingAsset.product_name}). ` +
          `Enable "Allow Multiple Assets" flag on user profile to assign multiple assets of the same type.`
        );
      }
    }

    // Update asset assignment - asset inherits location from user
    // await pool.request()
    //   .input('id', sql.UniqueIdentifier, id)
    //   .input('userId', sql.UniqueIdentifier, user_id)
    //   .query(`
    //     UPDATE assets
    //     SET assigned_to = @userId, status = 'assigned', updated_at = GETUTCDATE()
    //     WHERE id = @id
    //   `);


    // Get the user performing the assignment
const activityActor = await getAssetActivityUser(pool, req);

// Update asset assignment
await pool.request()
  .input('id', sql.UniqueIdentifier, id)
  .input('userId', sql.UniqueIdentifier, user_id)
  .query(`
    UPDATE assets
    SET assigned_to = @userId,
        status = 'assigned',
        updated_at = GETUTCDATE()
    WHERE id = @id
  `);

// Record assignment in Activity History
// const assignmentActivity = createAssetActivityEntry(
//   'ASSET_ASSIGNED',
//   activityActor,
//   {
//     assigned_to: {
//       old: asset.assigned_to || null,
//       new: user_id
//     },
//     status: {
//       old: asset.status,
//       new: 'assigned'
//     }
//   }
// );

    const assignmentActivity = createAssetActivityEntry(
  'ASSET_ASSIGNED',
  activityActor,
  {
    assigned_to: {
      old: asset.assigned_to
        ? {
            user_id: asset.assigned_to,
            name: `${asset.previous_user_first_name || ''} ${asset.previous_user_last_name || ''}`.trim(),
            employee_id: asset.previous_employee_id || null
          }
        : null,

      new: {
        user_id: user.user_id,
        name: `${user.first_name || ''} ${user.last_name || ''}`.trim(),
        employee_id: user.employee_id || null
      }
    },
    status: {
      old: asset.status,
      new: 'assigned'
    }
  }
);

// await appendAssetActivityHistory(pool, id, assignmentActivity);

await appendAssetActivityHistory(pool, id, assignmentActivity);
    // Log assignment movement
    const updatedAssetData = {
      id: id,
      asset_tag: asset.asset_tag,
      assigned_to: user_id,
      location_id: user.location_id,
      status: 'assigned'
    };

    const previousData = {
      assigned_to: asset.assigned_to,
      location_id: asset.previous_location_id || null  // Get location from previous user
    };

    await logAssetAssignmentChange(
      updatedAssetData,
      previousData,
      // req.user?.id || req.user?.user_id,
      activityActor.user_id
    );

    sendSuccess(res, {
      asset_id: id,
      asset_tag: asset.asset_tag,
      assigned_to: {
        user_id: user.user_id,
        name: `${user.first_name} ${user.last_name}`,
        email: user.email
      },
      assigned_at: new Date().toISOString()
    }, 'Asset assigned successfully');
  })
);

// POST /assets/:id/unassign - Unassign asset from user
router.post('/:id/unassign',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const pool = await connectDB();

    // Check if asset exists and is assigned, get previous user's location
    const assetResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
       SELECT
  a.id,
  a.asset_tag,
  a.status,
  a.assigned_to,
  prev_user.location_id AS previous_location_id,
  prev_user.first_name AS previous_user_first_name,
  prev_user.last_name AS previous_user_last_name,
  prev_user.employee_id AS previous_employee_id
FROM assets a
LEFT JOIN USER_MASTER prev_user
  ON a.assigned_to = prev_user.user_id
WHERE a.id = @id AND a.is_active = 1
      `);

    if (assetResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = assetResult.recordset[0];

    if (asset.status !== 'assigned' && asset.assigned_to === null) {
      return sendConflict(res, 'Asset is not currently assigned');
    }

    // Update asset to unassign
    // await pool.request()
    //   .input('id', sql.UniqueIdentifier, id)
    //   .query(`
    //     UPDATE assets
    //     SET assigned_to = NULL, status = 'available', updated_at = GETUTCDATE()
    //     WHERE id = @id
    //   `);

    // Get the user performing the unassignment
const activityActor = await getAssetActivityUser(pool, req);

// Update asset to unassign
await pool.request()
  .input('id', sql.UniqueIdentifier, id)
  .query(`
    UPDATE assets
    SET assigned_to = NULL,
        status = 'available',
        updated_at = GETUTCDATE()
    WHERE id = @id
  `);

// Record unassignment in Activity History
// const unassignmentActivity = createAssetActivityEntry(
//   'ASSET_UNASSIGNED',
//   activityActor,
//   {
//     assigned_to: {
//       old: asset.assigned_to,
//       new: null
//     },
//     status: {
//       old: asset.status,
//       new: 'available'
//     }
//   }
// );

    const unassignmentActivity = createAssetActivityEntry(
  'ASSET_UNASSIGNED',
  activityActor,
  {
    assigned_to: {
      old: asset.assigned_to
        ? {
            user_id: asset.assigned_to,
            name: `${asset.previous_user_first_name || ''} ${asset.previous_user_last_name || ''}`.trim(),
            employee_id: asset.previous_employee_id || null
          }
        : null,

      new: null
    },
    status: {
      old: asset.status,
      new: 'available'
    }
  }
);

await appendAssetActivityHistory(pool, id, unassignmentActivity);

await appendAssetActivityHistory(pool, id, unassignmentActivity);

    // Log unassignment movement
    const updatedAssetData = {
      id: id,
      asset_tag: asset.asset_tag,
      assigned_to: null,
      location_id: null,
      status: 'available'
    };

    const previousData = {
      assigned_to: asset.assigned_to,
      location_id: asset.previous_location_id || null
    };

    await logAssetAssignmentChange(
      updatedAssetData,
      previousData,
      activityActor.user_id
    );

    sendSuccess(res, {
      asset_id: id,
      asset_tag: asset.asset_tag,
      unassigned_at: new Date().toISOString()
    }, 'Asset unassigned successfully');
  })
);

// POST /assets/:id/restore - Restore soft deleted asset
router.post('/:id/restore',
  requireDynamicPermission(),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;

    const pool = await connectDB();

    // Check if asset exists and is soft deleted
    const existingResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT id, asset_tag, status FROM assets WHERE id = @id AND is_active = 0');

    if (existingResult.recordset.length === 0) {
      return sendNotFound(res, 'Deleted asset not found');
    }

    // Restore asset - mark as active and set to available status
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        UPDATE assets
        SET is_active = 1, status = 'available', updated_at = GETUTCDATE()
        WHERE id = @id
      `);

    sendSuccess(res, null, 'Asset restored successfully');
  })
);

// POST /assets/:id/lifecycle/renew - Renew/extend warranty
router.post('/:id/lifecycle/renew',
  requireRole(['superadmin', 'admin', 'coordinator']),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { new_warranty_end_date, new_warranty_start_date, notes } = req.body;

    if (!new_warranty_end_date) {
      return sendError(res, 'New warranty end date is required', 400);
    }

    const pool = await connectDB();

    // Check if asset exists
    const existingResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT id, asset_tag, warranty_end_date, warranty_start_date FROM assets WHERE id = @id AND is_active = 1');

    if (existingResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = existingResult.recordset[0];
    const oldWarrantyEndDate = asset.warranty_end_date;

    // Update warranty dates
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('warranty_end_date', sql.Date, new_warranty_end_date)
      .input('warranty_start_date', sql.Date, new_warranty_start_date || asset.warranty_start_date)
      .input('notes', sql.Text, notes || null)
      .query(`
        UPDATE assets
        SET warranty_end_date = @warranty_end_date,
            warranty_start_date = COALESCE(@warranty_start_date, warranty_start_date),
            notes = CASE WHEN @notes IS NOT NULL THEN COALESCE(notes, '') + CHAR(10) + 'Warranty renewed: ' + @notes ELSE notes END,
            updated_at = GETUTCDATE()
        WHERE id = @id
      `);

    sendSuccess(res, {
      asset_id: id,
      asset_tag: asset.asset_tag,
      old_warranty_end_date: oldWarrantyEndDate,
      new_warranty_end_date: new_warranty_end_date,
      new_warranty_start_date: new_warranty_start_date || asset.warranty_start_date
    }, 'Warranty renewed successfully');
  })
);

// POST /assets/:id/lifecycle/dispose - Dispose an asset
router.post('/:id/lifecycle/dispose',
  requireRole(['superadmin', 'admin', 'coordinator']),
  validateUUID('id'),
  asyncHandler(async (req, res) => {
    const { id } = req.params;
    const { disposal_reason, disposal_method, notes } = req.body;
    const performedBy = req.user.user_id;

    if (!disposal_reason) {
      return sendError(res, 'Disposal reason is required', 400);
    }

    if (!disposal_method) {
      return sendError(res, 'Disposal method is required', 400);
    }

    const pool = await connectDB();

    // Check if asset exists
    const existingResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`
        SELECT a.id, a.asset_tag, a.status, a.assigned_to, a.condition_status,
               u.first_name + ' ' + u.last_name as assigned_to_name,
               l.id as location_id, l.name as location_name
        FROM assets a
        LEFT JOIN USER_MASTER u ON a.assigned_to = u.user_id
        LEFT JOIN locations l ON a.location_id = l.id
        WHERE a.id = @id AND a.is_active = 1
      `);

    if (existingResult.recordset.length === 0) {
      return sendNotFound(res, 'Asset not found');
    }

    const asset = existingResult.recordset[0];

    // Get performer details
    const performerResult = await pool.request()
      .input('user_id', sql.UniqueIdentifier, performedBy)
      .query('SELECT first_name, last_name FROM USER_MASTER WHERE user_id = @user_id');

    const performerName = performerResult.recordset.length > 0
      ? `${performerResult.recordset[0].first_name} ${performerResult.recordset[0].last_name}`
      : 'System';

    // Update asset status to disposed
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('disposal_reason', sql.VarChar(100), disposal_reason)
      .input('disposal_method', sql.VarChar(50), disposal_method)
      .input('disposed_by', sql.UniqueIdentifier, performedBy)
      .input('notes', sql.Text, notes || null)
      .query(`
        UPDATE assets
        SET status = 'disposed',
            disposed_date = CAST(GETUTCDATE() AS DATE),
            disposal_reason = @disposal_reason,
            disposal_method = @disposal_method,
            disposed_by = @disposed_by,
            assigned_to = NULL,
            notes = CASE WHEN @notes IS NOT NULL THEN COALESCE(notes, '') + CHAR(10) + 'Disposed: ' + @notes ELSE notes END,
            updated_at = GETUTCDATE()
        WHERE id = @id
      `);

    // Create movement record for disposal
    const movementId = uuidv4();
    await pool.request()
      .input('id', sql.UniqueIdentifier, movementId)
      .input('asset_id', sql.UniqueIdentifier, id)
      .input('asset_tag', sql.VarChar(50), asset.asset_tag)
      .input('movement_type', sql.VarChar(50), 'disposed')
      .input('status', sql.VarChar(50), 'disposed')
      .input('previous_user_id', sql.UniqueIdentifier, asset.assigned_to)
      .input('previous_user_name', sql.NVarChar(200), asset.assigned_to_name)
      .input('previous_location_id', sql.UniqueIdentifier, asset.location_id)
      .input('previous_location_name', sql.NVarChar(200), asset.location_name)
      .input('reason', sql.Text, `${disposal_reason} - ${disposal_method}${notes ? ': ' + notes : ''}`)
      .input('performed_by', sql.UniqueIdentifier, performedBy)
      .input('performed_by_name', sql.NVarChar(200), performerName)
      .query(`
        INSERT INTO ASSET_MOVEMENTS (
          id, asset_id, asset_tag, movement_type, status,
          previous_user_id, previous_user_name,
          previous_location_id, previous_location_name,
          movement_date, reason, performed_by, performed_by_name, created_at
        ) VALUES (
          @id, @asset_id, @asset_tag, @movement_type, @status,
          @previous_user_id, @previous_user_name,
          @previous_location_id, @previous_location_name,
          GETUTCDATE(), @reason, @performed_by, @performed_by_name, GETUTCDATE()
        )
      `);

    sendSuccess(res, {
      asset_id: id,
      asset_tag: asset.asset_tag,
      disposed_date: new Date().toISOString().split('T')[0],
      disposal_reason,
      disposal_method,
      movement_id: movementId
    }, 'Asset disposed successfully');
  })
);

// ===========================================
// REPAIR HISTORY & TICKETS ROUTES FOR ASSETS
// ===========================================
const RepairHistoryController = require('../../controllers/repairHistoryController');
const TicketAssetsController = require('../../controllers/ticketAssetsController');
const FaultAnalysisController = require('../../controllers/faultAnalysisController');
const { query } = require('mssql');


/**
 * GET /assets/:id/repair-history
 * Get repair history for an asset
 */
router.get('/:id/repair-history',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    req.params.assetId = req.params.id;
    return RepairHistoryController.getAssetRepairHistory(req, res);
  })
);

/**
 * GET /assets/:id/repair-stats
 * Get repair statistics for an asset
 */
router.get('/:id/repair-stats',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    req.params.assetId = req.params.id;
    return RepairHistoryController.getAssetRepairStats(req, res);
  })
);

/**
 * GET /assets/:id/tickets
 * Get all tickets linked to an asset
 */
router.get('/:id/tickets',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    req.params.assetId = req.params.id;
    return TicketAssetsController.getAssetTickets(req, res);
  })
);

/**
 * GET /assets/:id/fault-flags
 * Get fault flags for an asset
 */
router.get('/:id/fault-flags',
  requireDynamicPermission(),
  asyncHandler(async (req, res) => {
    req.params.assetId = req.params.id;
    return FaultAnalysisController.getAssetFlags(req, res);
  })
);

module.exports = router;
