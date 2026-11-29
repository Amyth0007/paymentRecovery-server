/**
 * ============================================================================
 * EMPLOYEE EXCEL IMPORT  —  POST /api/v1/workforce/employees/import
 * ============================================================================
 *
 * FLOW
 *   app.ts -> workforce.routes.ts (multer: .xlsx in memory, <= 4 MB)
 *          -> importEmployeesFromWorkbook() -> PostgreSQL (workforce_employees)
 *
 * WALKTHROUGH (all-or-nothing: either every row is created or none is)
 *   1. Load the first worksheet; it needs a header row + >= 1 data row, max 5,000 rows.
 *   2. Map header text -> column number. Headers are matched case/space-insensitively,
 *      so "Employee Number", "employeeNumber" and "EMPLOYEE NUMBER" are the same.
 *      Required: employeeNumber, firstName, joiningDate, employmentType.
 *      Optional: lastName, email, phone, dateOfBirth, status, department, designation.
 *   3. Load the org's ACTIVE departments + designations, to turn names into ids.
 *   4. For each non-empty row: resolve names, normalise ("Daily Wage" -> "daily_wage"),
 *      validate with employeeCreateSchema, detect duplicate numbers inside the file.
 *      Problems are collected per row, not thrown.
 *   5. Any row errors  -> return { createdCount: 0, errors } (nothing is written).
 *   6. Any employee number already in the DB -> 409 CONFLICT.
 *   7. Insert all rows in ONE transaction, 500 rows per INSERT statement.
 *   8. Write one audit entry "workforce.employee_imported".
 *
 * EXAMPLE
 *   Sheet row 2:  Employee Number | First Name | Joining Date | Employment Type | Department
 *                 emp-0042        | Asha       | 2026-04-01   | Daily Wage      | Sales
 *   -> inserted:  { employeeNumber: "EMP-0042", firstName: "Asha", joiningDate: "2026-04-01",
 *                   employmentType: "daily_wage", status: "active", departmentId: "dep-sales",
 *                   organizationId: "org-1" }
 *   -> response:  { createdCount: 1, errors: [] }
 *   Bad row 3 (Department "Salez"):
 *   -> response:  { createdCount: 0, errors: [{ row: 3, message: "Unknown department: Salez" }] }
 * ============================================================================
 */
import ExcelJS from "exceljs";
import { and, eq, inArray } from "drizzle-orm";
import { AppError } from "../../common/errors/app-error.js";
import type { AuthContext } from "../../common/auth/auth-context.js";
import { recordAudit, type RequestMeta } from "../audit-logs/audit.service.js";
import { db } from "../../database/connection.js";
import {
  departments as departmentsTable,
  designations as designationsTable,
  workforceEmployees,
} from "../../database/schema.js";
import { employeeCreateSchema } from "./workforce.schemas.js";

/**
 * Normalises any Excel cell value to trimmed text.
 * Examples: Date(2026-04-01) -> "2026-04-01"; rich text / hyperlink { text: " Asha " } -> "Asha";
 *           42 -> "42"; null -> "".
 */
function cellText(value: ExcelJS.CellValue): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object" && value && "text" in value) return String(value.text ?? "").trim();
  return String(value ?? "").trim();
}

/**
 * Parses an uploaded .xlsx and bulk-creates employees (see the walkthrough at the top of the file).
 *
 * @returns { createdCount, errors } — errors is non-empty only when nothing was created.
 * @throws 422 bad/empty workbook or missing columns, 409 employee numbers already exist.
 */
export async function importEmployeesFromWorkbook(
  actor: AuthContext,
  organizationId: string,
  buffer: Buffer,
  meta: RequestMeta,
) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as never);
  const sheet = workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2)
    throw new AppError(
      "VALIDATION_ERROR",
      "The workbook needs a header row and at least one employee row",
      422,
    );
  if (sheet.rowCount > 5001)
    throw new AppError("VALIDATION_ERROR", "Import is limited to 5,000 employee rows", 422);
  // Step 2: "Employee Number" -> "employeenumber" -> column index.
  const headers = new Map<string, number>();
  sheet
    .getRow(1)
    .eachCell((cell, column) =>
      headers.set(cellText(cell.value).toLowerCase().replace(/\s+/g, ""), column),
    );
  const required = ["employeenumber", "firstname", "joiningdate", "employmenttype"];
  const missing = required.filter((header) => !headers.has(header));
  if (missing.length)
    throw new AppError("VALIDATION_ERROR", `Missing required columns: ${missing.join(", ")}`, 422);
  // Step 3: two independent lookups, run in parallel.
  const [departments, designations] = await Promise.all([
    db
      .select({ id: departmentsTable.id, name: departmentsTable.name })
      .from(departmentsTable)
      .where(
        and(
          eq(departmentsTable.organizationId, organizationId),
          eq(departmentsTable.status, "active"),
        ),
      ),
    db
      .select({ id: designationsTable.id, name: designationsTable.name })
      .from(designationsTable)
      .where(
        and(
          eq(designationsTable.organizationId, organizationId),
          eq(designationsTable.status, "active"),
        ),
      ),
  ]);
  const departmentByName = new Map(departments.map((item) => [item.name.toLowerCase(), item.id]));
  const designationByName = new Map(designations.map((item) => [item.name.toLowerCase(), item.id]));
  const rows: Array<typeof workforceEmployees.$inferInsert> = [];
  const errors: Array<{ row: number; message: string }> = [];
  const seen = new Set<string>();
  // Step 4: validate every row; rowNumber is the Excel row shown to the user (header = row 1).
  for (let rowNumber = 2; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber);
    let hasData = false;
    row.eachCell({ includeEmpty: false }, (cell) => {
      if (cell.value !== null && cell.value !== undefined && cell.value !== "") hasData = true;
    });
    if (!hasData) continue;
    const get = (name: string) => {
      const column = headers.get(name.toLowerCase().replace(/\s+/g, ""));
      return column ? cellText(row.getCell(column).value) : "";
    };
    const departmentName = get("department");
    const designationName = get("designation");
    const departmentId = departmentName ? departmentByName.get(departmentName.toLowerCase()) : null;
    const designationId = designationName
      ? designationByName.get(designationName.toLowerCase())
      : null;
    if (departmentName && !departmentId)
      errors.push({ row: rowNumber, message: `Unknown department: ${departmentName}` });
    if (designationName && !designationId)
      errors.push({ row: rowNumber, message: `Unknown designation: ${designationName}` });
    const candidate = {
      employeeNumber: get("employeeNumber"),
      firstName: get("firstName"),
      lastName: get("lastName"),
      email: get("email"),
      phone: get("phone"),
      dateOfBirth: get("dateOfBirth") || null,
      joiningDate: get("joiningDate"),
      employmentType: get("employmentType").toLowerCase().replace(/[ -]+/g, "_"),
      status: get("status") || "active",
      departmentId,
      designationId,
    };
    const parsed = employeeCreateSchema.safeParse(candidate);
    if (!parsed.success)
      errors.push({
        row: rowNumber,
        message: parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      });
    else {
      const number = parsed.data.employeeNumber.toUpperCase();
      if (seen.has(number))
        errors.push({
          row: rowNumber,
          message: `Duplicate employee number in workbook: ${number}`,
        });
      seen.add(number);
      // Former Mongoose setters: uppercase employee number, lowercase email, trim.
      rows.push({
        ...parsed.data,
        employeeNumber: number.trim(),
        ...(parsed.data.email !== undefined
          ? { email: parsed.data.email.trim().toLowerCase() }
          : {}),
        organizationId,
      });
    }
  }
  // Step 5: report all problems at once and write nothing.
  if (errors.length) return { createdCount: 0, errors };
  if (!rows.length) throw new AppError("VALIDATION_ERROR", "No employee data rows were found", 422);
  // Step 6: employee numbers are unique per organisation.
  const employeeNumbers: string[] = rows.map((row) => String(row.employeeNumber));
  const existing = await db
    .select({ employeeNumber: workforceEmployees.employeeNumber })
    .from(workforceEmployees)
    .where(
      and(
        eq(workforceEmployees.organizationId, organizationId),
        inArray(workforceEmployees.employeeNumber, employeeNumbers),
      ),
    );
  if (existing.length)
    throw new AppError(
      "CONFLICT",
      `Employee numbers already exist: ${existing.map((item) => item.employeeNumber).join(", ")}`,
      409,
    );
  // Step 7: one transaction, chunks of 500 rows per INSERT (keeps statements under the
  // PostgreSQL bind-parameter limit).
  const created = await db.transaction(async (tx) => {
    const inserted: Array<{ id: string }> = [];
    for (let index = 0; index < rows.length; index += 500)
      inserted.push(
        ...(await tx
          .insert(workforceEmployees)
          .values(rows.slice(index, index + 500))
          .returning({ id: workforceEmployees.id })),
      );
    return inserted;
  });
  await recordAudit({
    actor,
    action: "workforce.employee_imported",
    entityType: "workforce_employee_import",
    entityId: organizationId,
    organizationId,
    after: { createdCount: created.length, employeeNumbers },
    meta,
  });
  return { createdCount: created.length, errors: [] };
}
