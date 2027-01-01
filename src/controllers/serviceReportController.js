/**
 * SERVICE REPORT CONTROLLER
 * Handles HTTP requests for service reports (repair/replace)
 */

// const ServiceReportModel = require('../models/serviceReport');
// const ServiceReportPDF = require('../utils/serviceReportPDF');
// const { sendSuccess, sendError, sendCreated, sendNotFound } = require('../utils/response');

const ServiceReportModel = require('../models/serviceReport');
const ServiceReportPDF = require('../utils/serviceReportPDF');
const ExcelJS = require('exceljs');

const {
  sendSuccess,
  sendError,
  sendCreated,
  sendNotFound
} = require('../utils/response');

class ServiceReportController {
  /**
   * Create a new service report
   * POST /api/service-reports
   */
  static async createReport(req, res) {
    try {
      console.log('Incoming service report:', {
      ticket_id: req.body.ticket_id,
      service_type: req.body.service_type,
      parts_used: req.body.parts_used
    });

      const {
        ticket_id,
        service_type,
        asset_id,
        replacement_asset_id,
        diagnosis,
        work_performed,
        condition_before,
        condition_after,
        total_parts_cost,
        labor_cost,
        engineer_notes,
        parts_used
      } = req.body;

      // Validation
      if (!ticket_id) {
        return sendError(res, 'Ticket ID is required', 400);
      }

      if (!service_type || !['repair', 'replace'].includes(service_type)) {
        return sendError(res, 'Valid service type (repair/replace) is required', 400);
      }

      if (service_type === 'replace' && !replacement_asset_id) {
        return sendError(res, 'Replacement asset is required for replacement service', 400);
      }

      // Get user ID from authenticated user
      const created_by = req.oauth.user.id;

      const reportData = {
        ticket_id,
        service_type,
        asset_id,
        replacement_asset_id: service_type === 'replace' ? replacement_asset_id : null,
        diagnosis,
        work_performed,
        condition_before,
        condition_after,
        total_parts_cost: total_parts_cost || 0,
        labor_cost: labor_cost || 0,
        engineer_notes,
        created_by
      };

      const report = await ServiceReportModel.createReport(reportData, parts_used || []);

      return sendCreated(res, report, 'Service report created successfully');
    } catch (error) {
      console.error('Create service report error:', error);
      return sendError(res, error.message || 'Failed to create service report', 500);
    }
  }

  /**
   * Get service report by ID
   * GET /api/service-reports/:reportId
   */
  static async getReportById(req, res) {
    try {
      const { reportId } = req.params;

      const report = await ServiceReportModel.getReportById(reportId);

      if (!report) {
        return sendNotFound(res, 'Service report not found');
      }

      return sendSuccess(res, report);
    } catch (error) {
      console.error('Get service report error:', error);
      return sendError(res, error.message || 'Failed to fetch service report', 500);
    }
  }

  /**
   * Get service report by ticket ID
   * GET /api/service-reports/ticket/:ticketId
   */
  static async getReportByTicketId(req, res) {
    try {
      const { ticketId } = req.params;

      const report = await ServiceReportModel.getReportByTicketId(ticketId);

      if (!report) {
        return sendSuccess(res, null, 'No service report found for this ticket');
      }

      return sendSuccess(res, report);
    } catch (error) {
      console.error('Get service report by ticket error:', error);
      return sendError(res, error.message || 'Failed to fetch service report', 500);
    }
  }

  /**
   * Get all service reports with filters
   * GET /api/service-reports
   */
  static async getReports(req, res) {
    try {
      const {
        page = 1,
        limit = 10,
        service_type,
        asset_id,
        created_by,
        date_from,
        date_to,
        search
      } = req.query;

      const filters = {};
      if (service_type) filters.service_type = service_type;
      if (asset_id) filters.asset_id = asset_id;
      if (created_by) filters.created_by = created_by;
      if (date_from) filters.date_from = date_from;
      if (date_to) filters.date_to = date_to;
      if (search) filters.search = search;

      const pagination = {
        page: parseInt(page),
        limit: parseInt(limit)
      };

      const result = await ServiceReportModel.getReports(filters, pagination);

      return sendSuccess(res, result);
    } catch (error) {
      console.error('Get service reports error:', error);
      return sendError(res, error.message || 'Failed to fetch service reports', 500);
    }
  }

  /**
   * Get spare parts consumption report
   * GET /api/service-reports/parts-consumption
   */
  static async getPartsConsumptionReport(req, res) {
    try {
      const { date_from, date_to, category_id } = req.query;

      const filters = {};
      if (date_from) filters.date_from = date_from;
      if (date_to) filters.date_to = date_to;
      if (category_id) filters.category_id = category_id;

      const report = await ServiceReportModel.getPartsConsumptionReport(filters);

      return sendSuccess(res, report);
    } catch (error) {
      console.error('Get parts consumption report error:', error);
      return sendError(res, error.message || 'Failed to fetch parts consumption report', 500);
    }
  }

  /**
   * Get available spare parts (component assets)
   * GET /api/service-reports/available-parts
   */
  static async getAvailableSpareParts(req, res) {
    try {
      const { category_id, location_id, search } = req.query;

      const filters = {};
      if (category_id) filters.category_id = category_id;
      if (location_id) filters.location_id = location_id;
      if (search) filters.search = search;

      const parts = await ServiceReportModel.getAvailableSpareParts(filters);

      return sendSuccess(res, { parts });
    } catch (error) {
      console.error('Get available spare parts error:', error);
      return sendError(res, error.message || 'Failed to fetch available spare parts', 500);
    }
  }

  /**
   * Get available replacement assets (standalone/parent assets)
   * GET /api/service-reports/available-replacement-assets
   */
  static async getAvailableReplacementAssets(req, res) {
    try {
      const { category_id, product_id, search } = req.query;

      const filters = {};
      if (category_id) filters.category_id = category_id;
      if (product_id) filters.product_id = product_id;
      if (search) filters.search = search;

      const assets = await ServiceReportModel.getAvailableReplacementAssets(filters);

      return sendSuccess(res, { assets });
    } catch (error) {
      console.error('Get available replacement assets error:', error);
      return sendError(res, error.message || 'Failed to fetch available replacement assets', 500);
    }
  }

  /**
   * Get detailed service reports with granular filters
   * GET /api/service-reports/detailed
   */
  static async getDetailedReports(req, res) {
    try {
      const {
        page = 1,
        limit = 20,
        date_from,
        date_to,
        service_type,
        engineer_id,
        location_id,
        department_id,
        search
      } = req.query;

      const filters = {};
      if (date_from) filters.date_from = date_from;
      if (date_to) filters.date_to = date_to;
      if (service_type) filters.service_type = service_type;
      if (engineer_id) filters.engineer_id = engineer_id;
      if (location_id) filters.location_id = location_id;
      if (department_id) filters.department_id = department_id;
      if (search) filters.search = search;

      const pagination = {
        page: parseInt(page),
        limit: parseInt(limit)
      };

      const result = await ServiceReportModel.getServiceReportsDetailed(filters, pagination);

      return sendSuccess(res, result);
    } catch (error) {
      console.error('Get detailed service reports error:', error);
      return sendError(res, error.message || 'Failed to fetch detailed service reports', 500);
    }
  }



  /**
 * Export filtered service reports to Excel
 * GET /api/service-reports/export/excel
 */
static async exportToExcel(req, res) {
  try {
    const {
      date_from,
      date_to,
      service_type,
      engineer_id,
      location_id,
      department_id,
      search
    } = req.query;

    // Prepare filters
    const filters = {};

    if (date_from) filters.date_from = date_from;
    if (date_to) filters.date_to = date_to;
    if (service_type) filters.service_type = service_type;
    if (engineer_id) filters.engineer_id = engineer_id;
    if (location_id) filters.location_id = location_id;
    if (department_id) filters.department_id = department_id;
    if (search) filters.search = search;

    // Fetch all matching reports
    const reports =
      await ServiceReportModel.getServiceReportsForExcel(filters);

    if (!reports || reports.length === 0) {
      return sendNotFound(res, 'No service reports found for export');
    }

    const workbook = new ExcelJS.Workbook();

    workbook.creator = 'PolePlus ITSM';
    workbook.created = new Date();

    const worksheet = workbook.addWorksheet('Service Reports');

    // Excel columns
    worksheet.columns = [
      { header: 'Report #', key: 'report_number', width: 20 },
      { header: 'Date', key: 'created_at', width: 18 },
      { header: 'Type', key: 'service_type', width: 16 },
      { header: 'Ticket', key: 'ticket_number', width: 20 },
      { header: 'Ticket Title', key: 'ticket_title', width: 35 },
      { header: 'Asset', key: 'asset_product_name', width: 25 },
      { header: 'Asset Tag', key: 'asset_tag', width: 20 },
      { header: 'Serial Number', key: 'asset_serial', width: 22 },
      { header: 'Engineer', key: 'engineer_name', width: 25 },
      { header: 'Location', key: 'location_name', width: 25 },
      { header: 'Building', key: 'location_building', width: 20 },
      { header: 'Department', key: 'department_name', width: 25 },
      { header: 'Parts Count', key: 'parts_count', width: 15 },
      { header: 'Parts Cost', key: 'total_parts_cost', width: 18 },
      { header: 'Labor Cost', key: 'labor_cost', width: 18 },
      { header: 'Total Cost', key: 'total_cost', width: 18 },
      { header: 'Diagnosis', key: 'diagnosis', width: 40 },
      { header: 'Work Performed', key: 'work_performed', width: 40 },
      { header: 'Condition Before', key: 'condition_before', width: 20 },
      { header: 'Condition After', key: 'condition_after', width: 20 },
      { header: 'Engineer Notes', key: 'engineer_notes', width: 40 }
    ];

    // Add report data
    reports.forEach(report => {
      worksheet.addRow({
        report_number: report.report_number,

        created_at: report.created_at
          ? new Date(report.created_at).toLocaleDateString('en-GB')
          : '',

        service_type:
          report.service_type === 'repair'
            ? 'Repair'
            : report.service_type === 'replace'
              ? 'Replacement'
              : report.service_type || '',

        ticket_number: report.ticket_number || '',
        ticket_title: report.ticket_title || '',
        asset_product_name: report.asset_product_name || '',
        asset_tag: report.asset_tag || '',
        asset_serial: report.asset_serial || '',
        engineer_name: report.engineer_name || '',
        location_name: report.location_name || '',
        location_building: report.location_building || '',
        department_name: report.department_name || '',

        parts_count: Number(report.parts_count || 0),
        total_parts_cost: Number(report.total_parts_cost || 0),
        labor_cost: Number(report.labor_cost || 0),
        total_cost: Number(report.total_cost || 0),

        diagnosis: report.diagnosis || '',
        work_performed: report.work_performed || '',
        condition_before: report.condition_before || '',
        condition_after: report.condition_after || '',
        engineer_notes: report.engineer_notes || ''
      });
    });

    // Header styling
    const headerRow = worksheet.getRow(1);

    headerRow.font = {
      bold: true,
      color: { argb: 'FFFFFFFF' },
      size: 11
    };

    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF1F4788' }
    };

    headerRow.alignment = {
      vertical: 'middle',
      horizontal: 'center'
    };

    headerRow.height = 25;

    // Currency formatting
    ['N', 'O', 'P'].forEach(column => {
      worksheet.getColumn(column).numFmt = '₹#,##0.00';
    });

    // Enable filters
    worksheet.autoFilter = {
      from: 'A1',
      to: 'U1'
    };

    // Freeze header
    worksheet.views = [
      {
        state: 'frozen',
        xSplit: 0,
        ySplit: 1
      }
    ];

    // Add borders
    worksheet.eachRow(row => {
      row.eachCell(cell => {
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFD0D0D0' } },
          left: { style: 'thin', color: { argb: 'FFD0D0D0' } },
          bottom: { style: 'thin', color: { argb: 'FFD0D0D0' } },
          right: { style: 'thin', color: { argb: 'FFD0D0D0' } }
        };

        cell.alignment = {
          vertical: 'middle',
          wrapText: true
        };
      });
    });

    // Generate Excel buffer
    const buffer = await workbook.xlsx.writeBuffer();

    const filename =
      `Service_Reports_${new Date().toISOString().split('T')[0]}.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );

    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`
    );

    res.setHeader('Content-Length', buffer.length);

    return res.send(buffer);

  } catch (error) {
    console.error('Service reports Excel export error:', error);

    return sendError(
      res,
      error.message || 'Failed to export service reports',
      500
    );
  }
}

  /**
   * Generate PDF for a single service report
   * GET /api/service-reports/:reportId/pdf?hideCost=true
   */
  static async generatePDF(req, res) {
    try {
      const { reportId } = req.params;
      const { hideCost } = req.query;

      const report = await ServiceReportModel.getReportForPDF(reportId);

      if (!report) {
        return sendNotFound(res, 'Service report not found');
      }

      // Pass hideCost option to PDF generator
      const options = {
        hideCost: hideCost === 'true' || hideCost === '1'
      };

      const pdfBuffer = await ServiceReportPDF.generateSingleReport(report, options);

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="ServiceReport_${report.report_number}.pdf"`);
      res.setHeader('Content-Length', pdfBuffer.length);

      return res.send(pdfBuffer);
    } catch (error) {
      console.error('Generate PDF error:', error);
      return sendError(res, error.message || 'Failed to generate PDF', 500);
    }
  }

  /**
   * Generate PDF for multiple service reports (bulk)
   * POST /api/service-reports/pdf/bulk
   * Body: { report_ids: [], hideCost: true }
   */
  static async generateBulkPDF(req, res) {
    try {
      const { report_ids, hideCost } = req.body;

      if (!report_ids || !Array.isArray(report_ids) || report_ids.length === 0) {
        return sendError(res, 'report_ids array is required', 400);
      }

      if (report_ids.length > 50) {
        return sendError(res, 'Maximum 50 reports can be exported at once', 400);
      }

      const reports = await ServiceReportModel.getReportsForBulkPDF(report_ids);

      if (reports.length === 0) {
        return sendNotFound(res, 'No service reports found');
      }

      // Pass hideCost option to PDF generator
      const options = {
        hideCost: hideCost === true || hideCost === 'true' || hideCost === '1'
      };

      const pdfBuffer = await ServiceReportPDF.generateBulkReport(reports, options);

      const filename = `ServiceReports_Bulk_${new Date().toISOString().split('T')[0]}.pdf`;

      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Length', pdfBuffer.length);

      return res.send(pdfBuffer);
    } catch (error) {
      console.error('Generate bulk PDF error:', error);
      return sendError(res, error.message || 'Failed to generate bulk PDF', 500);
    }
  }

  /**
   * Create a draft service report (for close request workflow)
   * POST /api/service-reports/draft
   */
  static async createDraftReport(req, res) {
    try {
      console.log('Incoming service report:', {
      ticket_id: req.body.ticket_id,
      service_type: req.body.service_type,
      parts_used: req.body.parts_used
    });

      const {
        ticket_id,
        service_type,
        asset_id,
        replacement_asset_id,
        fault_type_id,
        diagnosis,
        work_performed,
        condition_before,
        condition_after,
        total_parts_cost,
        labor_cost,
        engineer_notes,
        parts_used
      } = req.body;

      // Validation
      if (!ticket_id) {
        return sendError(res, 'Ticket ID is required', 400);
      }

      if (!service_type || !['repair', 'replace'].includes(service_type)) {
        return sendError(res, 'Valid service type (repair/replace) is required', 400);
      }

      if (service_type === 'replace' && !replacement_asset_id) {
        return sendError(res, 'Replacement asset is required for replacement service', 400);
      }

      // Get user ID from authenticated user
      const created_by = req.oauth.user.id;

      const reportData = {
        ticket_id,
        service_type,
        asset_id,
        replacement_asset_id: service_type === 'replace' ? replacement_asset_id : null,
        fault_type_id: service_type === 'repair' ? fault_type_id : null,
        diagnosis,
        work_performed,
        condition_before,
        condition_after,
        total_parts_cost: total_parts_cost || 0,
        labor_cost: labor_cost || 0,
        engineer_notes,
        created_by
      };

      const report = await ServiceReportModel.createDraftReport(reportData, parts_used || []);

      return sendCreated(res, report, 'Draft service report created successfully');
    } catch (error) {
      console.error('Create draft service report error:', error);
      return sendError(res, error.message || 'Failed to create draft service report', 500);
    }
  }

  /**
   * Get draft service report by ticket ID
   * GET /api/service-reports/draft/ticket/:ticketId
   */
  static async getDraftReportByTicketId(req, res) {
    try {
      const { ticketId } = req.params;

      const report = await ServiceReportModel.getDraftReportByTicketId(ticketId);

      if (!report) {
        return sendSuccess(res, null, 'No draft service report found for this ticket');
      }

      return sendSuccess(res, report);
    } catch (error) {
      console.error('Get draft service report by ticket error:', error);
      return sendError(res, error.message || 'Failed to fetch draft service report', 500);
    }
  }
}

module.exports = ServiceReportController;
