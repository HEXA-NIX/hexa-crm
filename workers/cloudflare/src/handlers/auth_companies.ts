import { DEFAULT_OPENAI_BASE_URL, sanitizeAiBaseUrl } from "../../../../src/lib/ai/provider";
import {
  createBackupEnvelope,
  createPreMigrationBackup,
  validateBackup,
  type BackupEnvelope,
} from "../../../../src/lib/backup/backup";
import { billingByCompany } from "../../../../src/lib/company/context";
import { validateProjectLogo } from "../../../../src/lib/projects/project-logo";
import type {
  AuthUser,
  Company,
  CompanyFinancialSummary,
  CompanyMember,
  CreateUserResult,
  Employee,
  LoginResult,
  Payroll,
  UserRole,
} from "../../../../src/lib/types";
import { validateUserAvatar } from "../../../../src/lib/users/user-avatar";
import { isVatRate } from "../../../../src/lib/vat";
import {
  bearerToken,
  canUserAccessCompany,
  chunkArray,
  collectAllKeysetPages,
  companiesVisibleToUser,
  decodeCursor,
  encodeCursor,
  formatCompanyRow,
  generateTemporaryPassword,
  hashCredential,
  HttpError,
  json,
  MAX_PAGE_LIMIT,
  type PaginatedResult,
  parseJsonArray,
  parsePaginationArgs,
  permanentPasswordError,
  pickDefaultCompanyId,
  publicUser,
  readSettings,
  requireActiveCompany,
  requireAdmin,
  requireAdminProjectManagement,
  toIso,
  tokenHash,
  verifyCredential,
  writeSetting,
} from "../db";
import type {
  CompanyRow,
  D1PreparedStatement,
  Env,
  RpcContext,
  UserRow,
} from "../types";
import { ensureDefaultLocation } from "./inventory_sales";

export const AUTH_COMPANIES_COMMANDS = new Set([
  "public_meta",
  "login",
  "logout",
  "session_me",
  "list_companies",
  "get_active_company",
  "set_active_company",
  "update_company_profile",
  "create_company",
  "billing_by_company",
  "group_financial_summary",
  "list_users",
  "upsert_user",
  "change_own_pin",
  "complete_forced_password_change",
  "get_settings",
  "update_settings",
  "list_employees",
  "upsert_employee",
  "list_payrolls",
  "upsert_payroll",
  "reset_demo",
  "export_backup",
  "pre_migration_backup",
  "restore_backup",
]);

const COMPANY_COLUMNS = `id, code, legal_name, trade_name, nif, kind, entity_type,
  address, postal_code, city, province, country, email, phone, logo_data_url, active, created_at`;

const COMPANY_LITE_COLUMNS = `id, code, legal_name, trade_name, nif, kind, entity_type,
  address, postal_code, city, province, country, email, phone, active, created_at`;

async function queryPagedById<T extends Record<string, unknown>>(
  buildStatement: (afterId: number, limit: number) => D1PreparedStatement,
): Promise<T[]> {
  const all: T[] = [];
  let afterId = 0;
  while (true) {
    const page = await buildStatement(afterId, MAX_PAGE_LIMIT).all<T>();
    all.push(...page.results);
    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
    if (!Number.isFinite(nextId) || nextId <= afterId) break;
    afterId = nextId;
  }
  return all;
}

async function loadActiveCompaniesPaged(
  env: Env,
  columns = COMPANY_COLUMNS,
): Promise<CompanyRow[]> {
  return queryPagedById<CompanyRow>((afterId, limit) =>
    env.DB.prepare(
      `SELECT ${columns} FROM companies WHERE active = 1 AND id > ? ORDER BY id ASC LIMIT ?`,
    ).bind(afterId, limit),
  );
}

async function loadUserCompanyMembershipsPaged(
  env: Env,
  userId: number,
): Promise<{ company_id: number; user_id: number; role: UserRole }[]> {
  const all: { company_id: number; user_id: number; role: UserRole }[] = [];
  let afterCompanyId = 0;
  while (true) {
    const page = await env.DB.prepare(
      "SELECT company_id, user_id, role FROM company_members WHERE user_id = ? AND company_id > ? ORDER BY company_id ASC LIMIT ?",
    )
      .bind(userId, afterCompanyId, MAX_PAGE_LIMIT)
      .all<{ company_id: number; user_id: number; role: UserRole }>();
    all.push(...page.results);
    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextId = Number(page.results[page.results.length - 1]?.company_id ?? 0);
    if (!Number.isFinite(nextId) || nextId <= afterCompanyId) break;
    afterCompanyId = nextId;
  }
  return all;
}

async function loadVisibleCompanies(
  env: Env,
  user: { id: number; is_master?: boolean | number },
  includeAll = false,
): Promise<Company[]> {
  const [compRows, memberRows] = await Promise.all([
    loadActiveCompaniesPaged(env, COMPANY_COLUMNS),
    loadUserCompanyMembershipsPaged(env, user.id),
  ]);
  const companies = compRows.map(formatCompanyRow);
  const members: CompanyMember[] = memberRows.map((m) => ({
    company_id: Number(m.company_id),
    user_id: Number(m.user_id),
    role: m.role,
  }));
  return companiesVisibleToUser(Number(user.id), members, companies, {
    isMaster: !!user.is_master,
    includeAll,
  });
}

function formatEmployeeRow(r: Record<string, unknown>): Employee {
  return {
    id: Number(r.id),
    company_id: Number(r.company_id),
    user_id: r.user_id == null ? null : Number(r.user_id),
    first_name: String(r.first_name ?? ""),
    last_name: String(r.last_name ?? ""),
    tax_id: String(r.tax_id ?? ""),
    social_security_number: String(r.social_security_number ?? ""),
    email: String(r.email ?? ""),
    phone: String(r.phone ?? ""),
    position: String(r.position ?? ""),
    contract_type: String(r.contract_type ?? ""),
    work_schedule: String(r.work_schedule ?? ""),
    collective_agreement: String(r.collective_agreement ?? ""),
    professional_group: String(r.professional_group ?? ""),
    start_date: r.start_date ? toIso(r.start_date).slice(0, 10) : null,
    end_date: r.end_date ? toIso(r.end_date).slice(0, 10) : null,
    annual_gross_cents: Number(r.annual_gross_cents ?? 0),
    payments_per_year: Number(r.payments_per_year ?? 12),
    iban: String(r.iban ?? ""),
    status: (r.status === "leave" || r.status === "ended" ? r.status : "active") as Employee["status"],
    notes: String(r.notes ?? ""),
    documents: parseJsonArray<{ title: string; url: string }>(r.documents, []),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function formatPayrollRow(r: Record<string, unknown>): Payroll {
  return {
    id: Number(r.id),
    company_id: Number(r.company_id),
    employee_id: Number(r.employee_id),
    period: String(r.period ?? ""),
    gross_cents: Number(r.gross_cents ?? 0),
    employee_ss_cents: Number(r.employee_ss_cents ?? 0),
    irpf_cents: Number(r.irpf_cents ?? 0),
    other_deductions_cents: Number(r.other_deductions_cents ?? 0),
    net_cents: Number(r.net_cents ?? 0),
    employer_ss_cents: Number(r.employer_ss_cents ?? 0),
    total_cost_cents: Number(r.total_cost_cents ?? 0),
    status: (["reviewed", "paid", "cancelled"].includes(String(r.status))
      ? String(r.status)
      : "draft") as Payroll["status"],
    document_name: String(r.document_name ?? ""),
    document_url: String(r.document_url ?? ""),
    paid_at: r.paid_at ? toIso(r.paid_at) : null,
    cash_movement_id: r.cash_movement_id == null ? null : Number(r.cash_movement_id),
    notes: String(r.notes ?? ""),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

async function fetchProjectIdsForUsers(
  env: Env,
  userIds: number[],
): Promise<Map<number, number[]>> {
  const result = new Map<number, number[]>();
  if (!userIds.length) return result;
  for (const chunk of chunkArray(userIds, 50)) {
    const placeholders = chunk.map(() => "?").join(",");
    let afterUserId = 0;
    let afterProjectId = 0;
    while (true) {
      const rows = await env.DB.prepare(
        `SELECT user_id, project_id
         FROM project_client_access
         WHERE user_id IN (${placeholders})
           AND (user_id > ? OR (user_id = ? AND project_id > ?))
         ORDER BY user_id ASC, project_id ASC
         LIMIT ?`,
      )
        .bind(...chunk, afterUserId, afterUserId, afterProjectId, MAX_PAGE_LIMIT)
        .all<{ user_id: number; project_id: number }>();
      for (const row of rows.results) {
        const uid = Number(row.user_id);
        const list = result.get(uid) ?? [];
        list.push(Number(row.project_id));
        result.set(uid, list);
      }
      if (rows.results.length < MAX_PAGE_LIMIT) break;
      const last = rows.results[rows.results.length - 1]!;
      const nextUid = Number(last.user_id);
      const nextPid = Number(last.project_id);
      if (nextUid === afterUserId && nextPid <= afterProjectId) break;
      afterUserId = nextUid;
      afterProjectId = nextPid;
    }
  }
  return result;
}

async function validateProjectIdsForClient(
  env: Env,
  role: UserRole,
  projectIds: unknown,
  companyId: number,
): Promise<number[]> {
  if (role !== "cliente") return [];
  const ids = Array.isArray(projectIds)
    ? [...new Set(projectIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
    : [];
  for (const projectId of ids) {
    const row = await env.DB.prepare(
      `SELECT id FROM work_projects
       WHERE id = ?
         AND (company_id = ? OR task_company_id = ?)
         AND status <> 'archived'
       LIMIT 1`,
    )
      .bind(projectId, companyId, companyId)
      .first<{ id: number }>();
    if (!row) {
      throw new HttpError("El proyecto asignado no está disponible en la empresa activa.", 400);
    }
  }
  return ids;
}

async function applyProjectClientAccess(
  env: Env,
  userId: number,
  role: UserRole,
  validatedIds: number[],
): Promise<void> {
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("DELETE FROM project_client_access WHERE user_id = ?").bind(userId),
  ];
  if (role === "cliente") {
    for (const projectId of validatedIds) {
      statements.push(
        env.DB.prepare("INSERT INTO project_client_access (project_id, user_id) VALUES (?, ?)").bind(
          projectId,
          userId,
        ),
      );
    }
  }
  await env.DB.batch(statements);
}

async function importLocalBackup(
  env: Env,
  payload: Record<string, unknown>,
  companyId: number,
  userId: number,
): Promise<Record<string, number>> {
  const products = Array.isArray(payload.products) ? (payload.products as Record<string, unknown>[]) : [];
  const customers = Array.isArray(payload.customers) ? (payload.customers as Record<string, unknown>[]) : [];
  const sales = Array.isArray(payload.sales) ? (payload.sales as Record<string, unknown>[]) : [];
  const saleLines = Array.isArray(payload.saleLines)
    ? (payload.saleLines as Record<string, unknown>[])
    : Array.isArray(payload.sale_lines)
      ? (payload.sale_lines as Record<string, unknown>[])
      : [];
  const cash = Array.isArray(payload.cash)
    ? (payload.cash as Record<string, unknown>[])
    : Array.isArray(payload.cash_movements)
      ? (payload.cash_movements as Record<string, unknown>[])
      : [];
  const invoices = Array.isArray(payload.invoices) ? (payload.invoices as Record<string, unknown>[]) : [];
  const expenses = Array.isArray(payload.expenses) ? (payload.expenses as Record<string, unknown>[]) : [];
  const projects = Array.isArray(payload.workProjects) ? (payload.workProjects as Record<string, unknown>[]) : [];
  const items = Array.isArray(payload.workItems) ? (payload.workItems as Record<string, unknown>[]) : [];

  const customerIds = new Map<number, number>();
  const productIds = new Map<number, number>();
  const saleIds = new Map<number, number>();
  const projectIds = new Map<number, number>();
  const imported = {
    products: 0,
    customers: 0,
    sales: 0,
    sale_lines: 0,
    invoices: 0,
    expenses: 0,
    cash: 0,
    projects: 0,
    items: 0,
  };

  for (const c of customers) {
    const name = String(c?.name ?? "").trim();
    if (!name) continue;
    const email = String(c?.email ?? "");
    const existing = await env.DB.prepare(
      "SELECT id FROM customers WHERE company_id = ? AND name = ? AND email = ? LIMIT 1",
    )
      .bind(companyId, name, email)
      .first<{ id: number }>();
    let nextId = existing?.id ? Number(existing.id) : 0;
    if (!nextId) {
      const res = await env.DB.prepare(
        "INSERT INTO customers (company_id, name, email, phone, nif, notes) VALUES (?, ?, ?, ?, ?, ?)",
      )
        .bind(companyId, name, email, String(c?.phone ?? ""), String(c?.nif ?? ""), String(c?.notes ?? ""))
        .run();
      nextId = Number(res.meta.last_row_id);
      imported.customers++;
    }
    if (c?.id != null) customerIds.set(Number(c.id), nextId);
  }

  const defaultLocId = await ensureDefaultLocation(env, companyId);
  for (const p of products) {
    const sku = String(p?.sku ?? `IMPORT-${p?.id ?? crypto.randomUUID()}`).trim();
    const existing = await env.DB.prepare("SELECT id FROM products WHERE company_id = ? AND sku = ? LIMIT 1")
      .bind(companyId, sku)
      .first<{ id: number }>();
    let nextId = existing?.id ? Number(existing.id) : 0;
    if (!nextId) {
      const stockVal = Number(p?.stock ?? 0);
      const res = await env.DB.prepare(
        `INSERT INTO products (
           company_id, sku, name, description, category, stock, min_stock,
           cost_cents, price_cents, vat_rate, active, condition_code, publication_status, sales_policy
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          companyId,
          sku,
          String(p?.name ?? sku),
          String(p?.description ?? ""),
          String(p?.category ?? ""),
          stockVal,
          Number(p?.min_stock ?? 0),
          Number(p?.cost_cents ?? 0),
          Number(p?.price_cents ?? 0),
          Number(p?.vat_rate ?? 21),
          p?.active !== false ? 1 : 0,
          String(p?.condition_code ?? "preowned"),
          String(p?.publication_status ?? "published"),
          String(p?.sales_policy ?? "own_stock"),
        )
        .run();
      nextId = Number(res.meta.last_row_id);
      if (defaultLocId != null && stockVal > 0) {
        await env.DB.prepare(
          `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
           ON CONFLICT(company_id, product_id, location_id) DO NOTHING`,
        )
          .bind(companyId, nextId, defaultLocId, stockVal, stockVal)
          .run();
      }
      imported.products++;
    }
    if (p?.id != null) productIds.set(Number(p.id), nextId);
  }

  for (const s of sales) {
    const baseNumber = String(s?.number ?? `IMPORT-${s?.id ?? crypto.randomUUID()}`);
    const existing = await env.DB.prepare("SELECT id FROM sales WHERE company_id = ? AND number = ? LIMIT 1")
      .bind(companyId, baseNumber)
      .first<{ id: number }>();
    const number = existing ? `${baseNumber}-IMP-${Date.now()}-${imported.sales}` : baseNumber;
    const customerId = s?.customer_id == null ? null : (customerIds.get(Number(s.customer_id)) ?? null);
    const soldAt = s?.sold_at ? String(s.sold_at) : new Date().toISOString();
    const res = await env.DB.prepare(
      `INSERT INTO sales (company_id, customer_id, number, sold_at, subtotal_cents, vat_cents, total_cents, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        companyId,
        customerId,
        number,
        soldAt,
        Number(s?.subtotal_cents ?? 0),
        Number(s?.vat_cents ?? 0),
        Number(s?.total_cents ?? 0),
        String(s?.notes ?? ""),
        String(s?.status ?? "completed"),
      )
      .run();
    const nextId = Number(res.meta.last_row_id);
    if (s?.id != null) saleIds.set(Number(s.id), nextId);
    imported.sales++;
  }

  for (const line of saleLines) {
    const saleId = saleIds.get(Number(line?.sale_id ?? line?.saleId));
    const productId = productIds.get(Number(line?.product_id ?? line?.productId));
    if (!saleId || !productId) continue;
    await env.DB.prepare(
      `INSERT INTO sale_lines (sale_id, product_id, qty, unit_price_cents, vat_rate, line_base_cents, line_vat_cents, line_total_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        saleId,
        productId,
        Number(line?.qty ?? 1),
        Number(line?.unit_price_cents ?? 0),
        Number(line?.vat_rate ?? 21),
        Number(line?.line_base_cents ?? 0),
        Number(line?.line_vat_cents ?? 0),
        Number(line?.line_total_cents ?? 0),
      )
      .run();
    imported.sale_lines++;
  }

  for (const invoice of invoices) {
    const series = String(invoice?.series ?? "F");
    const baseNumber = String(invoice?.number ?? `IMP-${crypto.randomUUID()}`);
    const existing = await env.DB.prepare(
      "SELECT id FROM invoices WHERE company_id = ? AND series = ? AND number = ? LIMIT 1",
    )
      .bind(companyId, series, baseNumber)
      .first<{ id: number }>();
    const number = existing ? `${baseNumber}-IMP-${Date.now()}-${imported.invoices}` : baseNumber;
    const customerId =
      invoice?.customer_id != null ? (customerIds.get(Number(invoice.customer_id)) ?? null) : null;
    await env.DB.prepare(
      `INSERT INTO invoices (
         company_id, sale_id, series, number, kind, status, issued_at, operation_date, due_at,
         seller_legal_name, seller_nif, seller_trade_name,
         customer_id, customer_name, customer_nif, customer_email,
         lines, base_cents, vat_cents, irpf_rate, irpf_cents, total_cents, paid_cents, payment_status, notes, created_by
       ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        companyId,
        series,
        number,
        String(invoice?.kind ?? "complete"),
        String(invoice?.status ?? "issued"),
        invoice?.issued_at ? String(invoice.issued_at) : new Date().toISOString(),
        String(invoice?.operation_date || new Date().toISOString().slice(0, 10)),
        invoice?.due_at ? String(invoice.due_at) : null,
        String(invoice?.seller_legal_name ?? ""),
        String(invoice?.seller_nif ?? ""),
        String(invoice?.seller_trade_name ?? ""),
        customerId,
        String(invoice?.customer_name ?? ""),
        String(invoice?.customer_nif ?? ""),
        String(invoice?.customer_email ?? ""),
        JSON.stringify(Array.isArray(invoice?.lines) ? invoice.lines : []),
        Number(invoice?.base_cents ?? 0),
        Number(invoice?.vat_cents ?? 0),
        Number(invoice?.irpf_rate ?? 0),
        Number(invoice?.irpf_cents ?? 0),
        Number(invoice?.total_cents ?? 0),
        Number(invoice?.paid_cents ?? 0),
        String(invoice?.payment_status ?? "pending"),
        String(invoice?.notes ?? ""),
        userId,
      )
      .run();
    imported.invoices++;
  }

  for (const expense of expenses) {
    const title = String(expense?.title ?? expense?.supplier_name ?? "Gasto importado");
    await env.DB.prepare(
      `INSERT INTO expense_documents (
         company_id, status, kind, title, supplier_name, supplier_tax_id, invoice_number,
         issued_at, accounting_date, due_at, deductible, category,
         base_cents, vat_rate, vat_cents, withholding_cents, total_cents,
         currency, notes, paid_cents, payment_status, source, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'local_backup', ?)`,
    )
      .bind(
        companyId,
        String(expense?.status ?? "review"),
        String(expense?.kind ?? "invoice"),
        title,
        String(expense?.supplier_name ?? ""),
        String(expense?.supplier_tax_id ?? ""),
        String(expense?.invoice_number ?? ""),
        expense?.issued_at ? String(expense.issued_at) : null,
        expense?.accounting_date ? String(expense.accounting_date) : null,
        expense?.due_at ? String(expense.due_at) : null,
        expense?.deductible !== false ? 1 : 0,
        String(expense?.category ?? "otros"),
        Number(expense?.base_cents ?? 0),
        Number(expense?.vat_rate ?? 21),
        Number(expense?.vat_cents ?? 0),
        Number(expense?.withholding_cents ?? 0),
        Number(expense?.total_cents ?? 0),
        String(expense?.currency ?? "EUR"),
        String(expense?.notes ?? ""),
        Number(expense?.paid_cents ?? 0),
        String(expense?.payment_status ?? "pending"),
        userId,
      )
      .run();
    imported.expenses++;
  }

  for (const m of cash) {
    await env.DB.prepare(
      "INSERT INTO cash_movements (company_id, kind, amount_cents, category, description, occurred_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(
        companyId,
        String(m?.kind ?? "income"),
        Number(m?.amount_cents ?? 0),
        String(m?.category ?? "otros"),
        String(m?.description ?? "Importado desde copia local"),
        m?.occurred_at ? String(m.occurred_at) : new Date().toISOString(),
      )
      .run();
    imported.cash++;
  }

  for (const p of projects) {
    const legacyProjectType =
      p?.project_type === "client" || p?.project_type === "internal"
        ? p.project_type
        : p?.customer_id != null
          ? "client"
          : "own";
    const requestedClientCompanyId = p?.client_company_id == null ? null : Number(p.client_company_id);
    const clientComp =
      requestedClientCompanyId == null
        ? null
        : await env.DB.prepare("SELECT id FROM companies WHERE id = ? AND active = 1")
            .bind(requestedClientCompanyId)
            .first<{ id: number }>();
    const clientCompanyId = clientComp ? requestedClientCompanyId : null;
    const taskCompanyId = legacyProjectType === "internal" && clientCompanyId != null ? clientCompanyId : companyId;
    const res = await env.DB.prepare(
      `INSERT INTO work_projects (
         uid, company_id, project_type, client_company_id, task_company_id,
         name, description, status, customer_id, value_cents, monthly_estimate_cents,
         start_date, target_date, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        companyId,
        legacyProjectType,
        clientCompanyId,
        taskCompanyId,
        String(p?.name ?? "Proyecto importado"),
        String(p?.description ?? ""),
        String(p?.status ?? "planned"),
        p?.customer_id != null ? (customerIds.get(Number(p.customer_id)) ?? null) : null,
        Number(p?.value_cents ?? 0),
        Number(p?.monthly_estimate_cents ?? 0),
        p?.start_date ? String(p.start_date) : null,
        p?.target_date ? String(p.target_date) : null,
        userId,
      )
      .run();
    const nextId = Number(res.meta.last_row_id);
    if (p?.id != null) projectIds.set(Number(p.id), nextId);
    imported.projects++;
  }

  for (const item of items) {
    await env.DB.prepare(
      `INSERT INTO work_items (company_id, project_id, title, description, type, status, priority, assignee_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
      .bind(
        companyId,
        item?.project_id != null ? (projectIds.get(Number(item.project_id)) ?? null) : null,
        String(item?.title ?? "Tarea importada"),
        String(item?.description ?? ""),
        String(item?.type ?? "task"),
        String(item?.status ?? "inbox"),
        String(item?.priority ?? "normal"),
        userId,
      )
      .run();
    imported.items++;
  }

  return imported;
}

export async function exportCompanyBackup(
  env: Env,
  companyId: number,
): Promise<BackupEnvelope> {
  const loadSettingsPaged = async () => {
    const all: Record<string, unknown>[] = [];
    let afterKey = "";
    while (true) {
      const page = await env.DB.prepare(
        "SELECT key, value FROM settings WHERE (key LIKE ? OR key = 'whatsapp_webhook_trace') AND key > ? ORDER BY key ASC LIMIT ?",
      )
        .bind(`company:${companyId}:%`, afterKey, MAX_PAGE_LIMIT)
        .all<Record<string, unknown>>();
      all.push(...page.results);
      if (page.results.length < MAX_PAGE_LIMIT) break;
      const nextKey = String(page.results[page.results.length - 1]?.key ?? "");
      if (!nextKey || nextKey <= afterKey) break;
      afterKey = nextKey;
    }
    return all;
  };

  const [
    products,
    customers,
    sales,
    saleLines,
    cashMovements,
    stockMovements,
    settings,
    users,
    workCategories,
    workProjects,
    workItems,
  ] = await Promise.all([
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, sku, name, description, category, stock, min_stock,
                cost_cents, price_cents, vat_rate, active, supplier_name, supplier_contact,
                supplier_email, supplier_phone, fulfillment_mode, stock_location, condition_code,
                publication_status, sales_policy, supplier_source_status, supply_status,
                supplier_last_verified_at, availability_eta, currency, image_url, evidence,
                created_at, updated_at
         FROM products
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, name, email, phone, nif, notes, created_at
         FROM customers
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, customer_id, number, sold_at, subtotal_cents,
                vat_cents, total_cents, refunded_cents, notes, status
         FROM sales
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT sl.id, sl.sale_id, sl.product_id, sl.qty, sl.returned_qty, sl.unit_price_cents,
                sl.vat_rate, sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents
         FROM sale_lines sl
         JOIN sales s ON s.id = sl.sale_id
         WHERE s.company_id = ? AND sl.id > ?
         ORDER BY sl.id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, project_id, kind, amount_cents, category, description, sale_id, occurred_at
         FROM cash_movements
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, product_id, delta, reason, ref_type, ref_id, created_at
         FROM stock_movements
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    loadSettingsPaged(),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT u.id, u.username, u.display_name, u.phone, u.avatar_data_url, u.role, u.active,
                u.created_at, u.must_change_password, u.temp_password_issued_at, u.is_master
         FROM users u
         INNER JOIN company_members cm ON cm.user_id = u.id
         WHERE cm.company_id = ? AND u.id > ?
         ORDER BY u.id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, name, normalized_name, color, archived_at, created_at, updated_at
         FROM work_categories
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, uid, company_id, project_type, client_company_id, task_company_id, customer_id,
                value_cents, monthly_estimate_cents, revenue_target_date, documents, requests,
                prd, tech_stack, brief, management, logo_data_url, name, description, status,
                start_date, target_date, created_by, created_at, updated_at
         FROM work_projects
         WHERE (company_id = ? OR task_company_id = ?) AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      env.DB.prepare(
        `SELECT id, company_id, parent_id, category_id, project_id, assignee_id, created_by,
                title, description, type, status, priority, start_date, due_date, sort_order,
                source_type, source_key, source_href, completed_at, review_messages,
                created_at, updated_at
         FROM work_items
         WHERE company_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
      ).bind(companyId, afterId, limit),
    ),
  ]);

  const backup = await createBackupEnvelope({
    backend: "d1",
    products,
    customers,
    sales,
    sale_lines: saleLines,
    cash_movements: cashMovements,
    stock_movements: stockMovements,
    settings,
    users,
    work_categories: workCategories,
    work_projects: workProjects,
    work_items: workItems,
  });

  await writeSetting(env.DB, companyId, "last_backup_at", backup.created_at);
  return backup;
}

export async function handleAuthCompaniesRpc(ctx: RpcContext): Promise<Response | null> {
  const { env, cmd, args, request, session } = ctx;
  if (!AUTH_COMPANIES_COMMANDS.has(cmd)) return null;

  switch (cmd) {
    case "public_meta": {
      const comp = await env.DB.prepare(
        "SELECT trade_name FROM companies WHERE active = 1 ORDER BY id LIMIT 1",
      ).first<{ trade_name?: string }>();
      if (comp?.trade_name) {
        return json({ shop_name: String(comp.trade_name) });
      }
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key='shop_name'").first<{
        value?: string;
      }>();
      return json({ shop_name: row?.value || "Hexa" });
    }

    case "login": {
      const username = String(args.username ?? "").trim().toLowerCase();
      const password = String(args.password ?? args.pin ?? "");
      const user = await env.DB.prepare("SELECT * FROM users WHERE username=? AND active=1")
        .bind(username)
        .first<UserRow & { pin_hash: string }>();
      if (!user || !(await verifyCredential(password, user.pin_hash))) {
        throw new HttpError("Usuario o contraseña incorrectos", 401);
      }
      const issuedAt = user.temp_password_issued_at ? Date.parse(user.temp_password_issued_at) : Number.NaN;
      if (user.must_change_password && (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000)) {
        throw new HttpError("La contraseña temporal ha caducado. Contacta al administrador.", 401);
      }

      const [compRows, memberRows] = await Promise.all([
        loadActiveCompaniesPaged(env, COMPANY_LITE_COLUMNS),
        queryPagedById<CompanyRow>((afterId, limit) =>
          env.DB.prepare(
            `SELECT c.id, c.code, c.legal_name, c.trade_name, c.nif, c.kind, c.entity_type,
                    c.address, c.postal_code, c.city, c.province, c.country, c.email, c.phone, c.active, c.created_at
             FROM companies c
             JOIN company_members m ON m.company_id = c.id
             WHERE m.user_id = ? AND c.active = 1 AND c.id > ?
             ORDER BY c.id ASC
             LIMIT ?`,
          ).bind(user.id, afterId, limit),
        ),
      ]);

      const allCompanies = compRows.map(formatCompanyRow);
      const memberCompanies = memberRows.map(formatCompanyRow);
      const accessible = memberCompanies;
      let activeCompanyId = pickDefaultCompanyId(accessible);
      if (activeCompanyId == null && user.is_master) {
        activeCompanyId = allCompanies[0]?.id ?? null;
      }

      const raw = crypto.randomUUID() + crypto.randomUUID();
      const expires = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
      await env.DB.prepare("INSERT INTO sessions(token_hash,user_id,active_company_id,expires_at) VALUES(?,?,?,?)")
        .bind(await tokenHash(raw), user.id, activeCompanyId, expires)
        .run();

      const result: LoginResult = {
        user: publicUser(
          user,
          accessible.map((c) => c.id),
        ),
        token: raw,
        companies: accessible,
        active_company_id: activeCompanyId,
      };
      return json(result);
    }

    case "logout": {
      const token = ctx.token ?? bearerToken(request, args);
      if (token) {
        await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await tokenHash(token)).run();
      }
      return json(null);
    }

    case "session_me": {
      if (!session) return json(null);
      const memberRows = await loadUserCompanyMembershipsPaged(env, Number(session.rawUser.id));
      const companyIds = memberRows.map((r) => Number(r.company_id));
      let projectIds: number[] | undefined;
      if (session.rawUser.role === "cliente") {
        const accessMap = await fetchProjectIdsForUsers(env, [Number(session.rawUser.id)]);
        projectIds = accessMap.get(Number(session.rawUser.id)) ?? [];
      }
      return json(publicUser(session.rawUser, companyIds, projectIds));
    }

    default:
      break;
  }

  if (!session) throw new HttpError("Sesión no válida o expirada", 401);

  switch (cmd) {
    case "list_companies": {
      const includeAll = !!args.include_all;
      if (includeAll && !session.rawUser.is_master) {
        throw new HttpError("Solo un perfil maestro puede ver todos los tenants", 403);
      }
      const visible = await loadVisibleCompanies(env, session.rawUser, includeAll);
      const pageArgs = parsePaginationArgs(args);
      if (!pageArgs.paginated) {
        return json(visible);
      }
      const decoded = decodeCursor<{ id?: unknown }>(pageArgs.cursor);
      const afterId = decoded && Number.isInteger(Number(decoded.id)) ? Number(decoded.id) : 0;
      const filtered = afterId > 0 ? visible.filter((c) => c.id > afterId) : visible;
      const items = filtered.slice(0, pageArgs.limit);
      const hasMore = filtered.length > pageArgs.limit;
      const nextCursor =
        hasMore && items.length > 0 ? encodeCursor({ id: items[items.length - 1]!.id }) : null;
      return json({ items, next_cursor: nextCursor, has_more: hasMore } satisfies PaginatedResult<Company>);
    }

    case "get_active_company": {
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const row = await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(companyId).first<CompanyRow>();
      return json(row && row.active ? formatCompanyRow(row) : null);
    }

    case "set_active_company": {
      const id = Number(args.company_id);
      if (!(await canUserAccessCompany(env, session.rawUser, id))) {
        throw new HttpError("No tienes acceso a esa empresa", 403);
      }
      await env.DB.prepare("UPDATE sessions SET active_company_id=? WHERE token_hash=?")
        .bind(id, await tokenHash(session.token))
        .run();
      const row = await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(id).first<CompanyRow>();
      if (!row || !row.active) throw new HttpError("Empresa no encontrada", 404);
      return json(formatCompanyRow(row));
    }

    case "update_company_profile": {
      requireAdminProjectManagement(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const current = await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(companyId).first<CompanyRow>();
      if (!current || !current.active) throw new HttpError("Empresa no encontrada", 404);

      const input = (args.input ?? {}) as Record<string, unknown>;
      const logo = input.logo_data_url === undefined ? String(current.logo_data_url ?? "") : String(input.logo_data_url ?? "");
      const logoError = validateProjectLogo(logo);
      if (logoError) throw new HttpError(logoError, 400);

      const legalName = input.legal_name === undefined ? String(current.legal_name ?? "") : String(input.legal_name ?? "").trim();
      const tradeName = input.trade_name === undefined ? String(current.trade_name ?? "") : String(input.trade_name ?? "").trim();
      const nif = input.nif === undefined ? String(current.nif ?? "") : String(input.nif ?? "").trim();
      const kind = input.kind === undefined ? String(current.kind ?? "generic") : String(input.kind ?? "generic");
      const entityType =
        input.entity_type === undefined ? String(current.entity_type ?? "otra") : String(input.entity_type ?? "otra");
      const address = input.address === undefined ? String(current.address ?? "") : String(input.address ?? "").trim();
      const postalCode =
        input.postal_code === undefined ? String(current.postal_code ?? "") : String(input.postal_code ?? "").trim();
      const city = input.city === undefined ? String(current.city ?? "") : String(input.city ?? "").trim();
      const province =
        input.province === undefined ? String(current.province ?? "") : String(input.province ?? "").trim();
      const country =
        input.country === undefined
          ? String(current.country ?? "España")
          : String(input.country ?? "España").trim() || "España";
      const email = input.email === undefined ? String(current.email ?? "") : String(input.email ?? "").trim();
      const phone = input.phone === undefined ? String(current.phone ?? "") : String(input.phone ?? "").trim();

      if (!["autonomo", "sl", "sa", "cooperativa", "otra"].includes(entityType)) {
        throw new HttpError("Tipo de entidad no válido", 400);
      }
      if (!["retail_secondhand", "software_studio", "generic"].includes(kind)) {
        throw new HttpError("Tipo de empresa no válido", 400);
      }
      if (!legalName || !tradeName) {
        throw new HttpError("El nombre legal y el nombre comercial son obligatorios", 400);
      }

      await env.DB.prepare(
        `UPDATE companies
         SET legal_name = ?, trade_name = ?, nif = ?, kind = ?, entity_type = ?,
             address = ?, postal_code = ?, city = ?, province = ?, country = ?,
             email = ?, phone = ?, logo_data_url = ?
         WHERE id = ? AND active = 1`,
      )
        .bind(
          legalName,
          tradeName,
          nif,
          kind,
          entityType,
          address,
          postalCode,
          city,
          province,
          country,
          email,
          phone,
          logo,
          companyId,
        )
        .run();

      const updated = await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(companyId).first<CompanyRow>();
      return json(formatCompanyRow(updated!));
    }

    case "create_company": {
      requireAdminProjectManagement(session.rawUser);
      const input = (args.input ?? {}) as Record<string, unknown>;
      const legalName = String(input.legal_name ?? "").trim();
      const tradeName = String(input.trade_name ?? legalName).trim();
      if (!legalName || !tradeName) {
        throw new HttpError("El nombre legal y el nombre comercial son obligatorios", 400);
      }
      const entityType = String(input.entity_type ?? "otra");
      if (!["autonomo", "sl", "sa", "cooperativa", "otra"].includes(entityType)) {
        throw new HttpError("Tipo de entidad no válido", 400);
      }
      const kind = String(input.kind ?? "generic");
      if (!["retail_secondhand", "software_studio", "generic"].includes(kind)) {
        throw new HttpError("Tipo de negocio no válido", 400);
      }
      const logo = String(input.logo_data_url ?? "");
      const logoError = validateProjectLogo(logo);
      if (logoError) throw new HttpError(logoError, 400);

      const requestedCode = String(input.code ?? tradeName)
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 12);
      const baseCode = requestedCode || `EMPRESA-${Date.now().toString().slice(-6)}`;
      let code = baseCode;
      let suffix = 2;
      while (await env.DB.prepare("SELECT id FROM companies WHERE code = ? LIMIT 1").bind(code).first()) {
        code = `${baseCode.slice(0, Math.max(1, 12 - String(suffix).length - 1))}-${suffix++}`;
      }

      const inserted = await env.DB.prepare(
        `INSERT INTO companies (
           code, legal_name, trade_name, nif, kind, entity_type,
           address, postal_code, city, province, country, email, phone, logo_data_url
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          code,
          legalName,
          tradeName,
          String(input.nif ?? "").trim(),
          kind,
          entityType,
          String(input.address ?? "").trim(),
          String(input.postal_code ?? "").trim(),
          String(input.city ?? "").trim(),
          String(input.province ?? "").trim(),
          String(input.country ?? "España").trim() || "España",
          String(input.email ?? "").trim(),
          String(input.phone ?? "").trim(),
          logo,
        )
        .run();
      const newCompanyId = Number(inserted.meta.last_row_id);

      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO company_members (company_id, user_id, role) VALUES (?, ?, 'admin')",
        ).bind(newCompanyId, session.rawUser.id),
        env.DB.prepare("INSERT OR IGNORE INTO fiscal_profiles (company_id) VALUES (?)").bind(newCompanyId),
        env.DB.prepare(
          "INSERT OR IGNORE INTO warehouses (company_id, code, name, is_default, active) VALUES (?, 'WH-MAIN', 'Almacén Principal', 1, 1)",
        ).bind(newCompanyId),
      ]);

      const wh = await env.DB.prepare("SELECT id FROM warehouses WHERE company_id = ? AND code = 'WH-MAIN'")
        .bind(newCompanyId)
        .first<{ id: number }>();
      if (wh?.id) {
        await env.DB.prepare(
          "INSERT OR IGNORE INTO stock_locations (warehouse_id, company_id, code, name, location_type, is_default, allow_negative_stock, active) VALUES (?, ?, 'LOC-MAIN', 'Ubicación Principal', 'warehouse', 1, 0, 1)",
        )
          .bind(wh.id, newCompanyId)
          .run();
      }

      const row = await env.DB.prepare("SELECT * FROM companies WHERE id=?").bind(newCompanyId).first<CompanyRow>();
      return json(formatCompanyRow(row!));
    }

    case "billing_by_company": {
      const visible = await loadVisibleCompanies(env, session.rawUser, false);
      const visibleIds = visible.map((c) => c.id);
      if (!visibleIds.length) return json([]);

      const allSales: { company_id: number; total_cents: number; status: string }[] = [];
      for (const chunk of chunkArray(visibleIds, 50)) {
        const placeholders = chunk.map(() => "?").join(",");
        const rows = await queryPagedById<{ id: number; company_id: number; total_cents: number; status: string }>(
          (afterId, limit) =>
            env.DB.prepare(
              `SELECT id, company_id, total_cents, status
               FROM sales
               WHERE company_id IN (${placeholders}) AND id > ?
               ORDER BY id ASC
               LIMIT ?`,
            ).bind(...chunk, afterId, limit),
        );
        for (const r of rows) {
          allSales.push({
            company_id: Number(r.company_id),
            total_cents: Number(r.total_cents ?? 0),
            status: String(r.status ?? ""),
          });
        }
      }
      return json(billingByCompany(allSales, visible));
    }

    case "group_financial_summary": {
      const visible = await loadVisibleCompanies(env, session.rawUser, false);
      const summaries = await Promise.all(
        visible.map(async (company): Promise<CompanyFinancialSummary> => {
          const [inv, exp, pay, cash] = await Promise.all([
            env.DB.prepare(
              `SELECT
                 COALESCE(SUM(CASE WHEN status = 'issued' THEN total_cents ELSE 0 END), 0) AS issued_total,
                 COALESCE(SUM(CASE WHEN status = 'issued' THEN paid_cents ELSE 0 END), 0) AS issued_paid
               FROM invoices WHERE company_id = ?`,
            )
              .bind(company.id)
              .first<{ issued_total: number; issued_paid: number }>(),
            env.DB.prepare(
              `SELECT
                 COALESCE(SUM(CASE WHEN status IN ('review','approved','paid') THEN total_cents ELSE 0 END), 0) AS received_total
               FROM expense_documents WHERE company_id = ?`,
            )
              .bind(company.id)
              .first<{ received_total: number }>(),
            env.DB.prepare("SELECT COALESCE(SUM(amount_cents), 0) AS received_paid FROM expense_payments WHERE company_id = ?")
              .bind(company.id)
              .first<{ received_paid: number }>(),
            env.DB.prepare(
              `SELECT
                 COALESCE(SUM(CASE WHEN kind = 'income' THEN amount_cents ELSE 0 END), 0) AS cash_income,
                 COALESCE(SUM(CASE WHEN kind = 'income' AND category = 'subvencion_cobrada' THEN amount_cents ELSE 0 END), 0) AS grant_income,
                 COALESCE(SUM(CASE WHEN kind = 'income' AND category IN ('inversion_recibida','prestamo_recibido') THEN amount_cents ELSE 0 END), 0) AS financing_income,
                 COALESCE(SUM(CASE WHEN kind = 'income' AND category = 'inversion_recibida' THEN amount_cents ELSE 0 END), 0) AS investment_income,
                 COALESCE(SUM(CASE WHEN kind = 'income' AND category = 'prestamo_recibido' THEN amount_cents ELSE 0 END), 0) AS loan_income,
                 COALESCE(SUM(CASE WHEN kind = 'expense' THEN amount_cents ELSE 0 END), 0) AS cash_expense
               FROM cash_movements WHERE company_id = ?`,
            )
              .bind(company.id)
              .first<{
                cash_income: number;
                grant_income: number;
                financing_income: number;
                investment_income: number;
                loan_income: number;
                cash_expense: number;
              }>(),
          ]);

          const issuedTotal = Number(inv?.issued_total ?? 0);
          const issuedPaid = Number(inv?.issued_paid ?? 0);
          return {
            company_id: company.id,
            code: company.code,
            trade_name: company.trade_name,
            issued_total_cents: issuedTotal,
            issued_paid_cents: issuedPaid,
            issued_pending_cents: Math.max(0, issuedTotal - issuedPaid),
            received_total_cents: Number(exp?.received_total ?? 0),
            received_paid_cents: Number(pay?.received_paid ?? 0),
            cash_income_cents: Number(cash?.cash_income ?? 0),
            grant_income_cents: Number(cash?.grant_income ?? 0),
            financing_income_cents: Number(cash?.financing_income ?? 0),
            investment_income_cents: Number(cash?.investment_income ?? 0),
            loan_income_cents: Number(cash?.loan_income ?? 0),
            cash_expense_cents: Number(cash?.cash_expense ?? 0),
          };
        }),
      );
      return json(summaries);
    }

    case "list_users": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const pageArgs = parsePaginationArgs(args);

      const fetchUsersPage = async (
        cursor: string | null,
        limit: number,
      ): Promise<PaginatedResult<AuthUser>> => {
        const decoded = decodeCursor<{ id?: unknown }>(cursor);
        const afterId = decoded && Number.isInteger(Number(decoded.id)) ? Number(decoded.id) : 0;
        const rows = session.rawUser.is_master
          ? await env.DB.prepare(
              `SELECT id, username, display_name, phone, avatar_data_url, role, active, created_at,
                      must_change_password, temp_password_issued_at, is_master
               FROM users
               WHERE id > ?
               ORDER BY id ASC
               LIMIT ?`,
            )
              .bind(afterId, limit + 1)
              .all<UserRow>()
          : await env.DB.prepare(
              `SELECT u.id, u.username, u.display_name, u.phone, u.avatar_data_url, u.role, u.active, u.created_at,
                      u.must_change_password, u.temp_password_issued_at, u.is_master
               FROM users u
               INNER JOIN company_members cm ON cm.user_id = u.id AND cm.company_id = ?
               WHERE u.id > ?
               ORDER BY u.id ASC
               LIMIT ?`,
            )
              .bind(companyId, afterId, limit + 1)
              .all<UserRow>();

        const hasMore = rows.results.length > limit;
        const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
        const projectMap = await fetchProjectIdsForUsers(
          env,
          slice.map((u) => Number(u.id)),
        );
        const items: AuthUser[] = slice.map((u) =>
          publicUser(u, undefined, projectMap.get(Number(u.id)) ?? []),
        );
        const nextCursor =
          hasMore && slice.length > 0 ? encodeCursor({ id: Number(slice[slice.length - 1]!.id) }) : null;
        return { items, next_cursor: nextCursor, has_more: hasMore };
      };

      if (pageArgs.paginated) {
        return json(await fetchUsersPage(pageArgs.cursor, pageArgs.limit));
      }
      return json(await collectAllKeysetPages(fetchUsersPage));
    }

    case "upsert_user": {
      requireAdmin(session.rawUser);
      const activeCompanyId = await requireActiveCompany(env, session.rawUser, session.token);
      const input = (args.input ?? {}) as Record<string, unknown>;
      const role: UserRole =
        input.role === "cliente" ? "cliente" : input.role === "cajero" ? "cajero" : "admin";

      if (role === "cliente") {
        const comp = await env.DB.prepare("SELECT kind FROM companies WHERE id = ?")
          .bind(activeCompanyId)
          .first<{ kind?: string }>();
        if (comp?.kind !== "software_studio") {
          throw new HttpError("El rol cliente solo está disponible para empresas Dev.", 400);
        }
        if (!Array.isArray(input.project_ids) || input.project_ids.length === 0) {
          throw new HttpError("Asigna al menos un proyecto al cliente.", 400);
        }
      }

      const username = String(input.username ?? "").trim().toLowerCase();
      if (!username) throw new HttpError("Usuario obligatorio", 400);
      const displayName = String(input.display_name ?? "").trim() || username;
      const avatarError = validateUserAvatar(input.avatar_data_url as string | undefined | null);
      if (avatarError) throw new HttpError(avatarError, 400);

      // Validate assigned client projects BEFORE mutating users / company_members / project_client_access.
      const validatedProjectIds = await validateProjectIdsForClient(
        env,
        role,
        input.project_ids,
        activeCompanyId,
      );

      const hasExplicitCompanyIds = Array.isArray(input.company_ids);
      let requestedCompanyIds: number[] = [];
      let actorAvailableIds: number[] = [];

      if (hasExplicitCompanyIds) {
        requestedCompanyIds = Array.from(
          new Set((input.company_ids as unknown[]).map(Number).filter((cid) => Number.isInteger(cid) && cid > 0)),
        );
        if (!requestedCompanyIds.length) {
          throw new HttpError("Selecciona al menos una empresa", 400);
        }
        if (session.rawUser.is_master) {
          const allActive = await queryPagedById<{ id: number }>((afterId, limit) =>
            env.DB.prepare("SELECT id FROM companies WHERE active = 1 AND id > ? ORDER BY id ASC LIMIT ?").bind(
              afterId,
              limit,
            ),
          );
          actorAvailableIds = allActive.map((r) => Number(r.id));
        } else {
          const avail = await loadUserCompanyMembershipsPaged(env, Number(session.rawUser.id));
          actorAvailableIds = avail.map((r) => Number(r.company_id));
        }
        if (requestedCompanyIds.some((cid) => !actorAvailableIds.includes(cid))) {
          throw new HttpError("No puedes asignar una empresa a la que no tienes acceso", 403);
        }
      }

      const id = Number(input.id ?? 0);
      const duplicate = await env.DB.prepare("SELECT id FROM users WHERE username = ? AND id <> ?")
        .bind(username, id)
        .first<{ id: number }>();
      if (duplicate) throw new HttpError("Ese nombre de usuario ya existe", 409);

      if (id) {
        if (!session.rawUser.is_master) {
          const member = await env.DB.prepare(
            "SELECT 1 FROM company_members WHERE company_id = ? AND user_id = ? LIMIT 1",
          )
            .bind(activeCompanyId, id)
            .first();
          if (!member) throw new HttpError("El usuario no pertenece a la empresa activa", 404);
        }
        const target = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
          .bind(id)
          .first<UserRow & { pin_hash: string }>();
        if (!target) throw new HttpError("Usuario no encontrado", 404);

        const targetMemberships = await loadUserCompanyMembershipsPaged(env, id);
        const targetMemberIds = targetMemberships.map((r) => Number(r.company_id));

        const affectedCompanyIds = hasExplicitCompanyIds
          ? Array.from(
              new Set([
                ...targetMemberIds.filter((cid) => actorAvailableIds.includes(cid)),
                ...requestedCompanyIds,
              ]),
            )
          : targetMemberIds;

        const proposedActive = input.active === false ? 0 : 1;
        for (const affectedCompanyId of affectedCompanyIds) {
          const otherAdmins = await env.DB.prepare(
            `SELECT COUNT(*) AS count
             FROM company_members m
             JOIN users u ON u.id = m.user_id
             WHERE m.company_id = ? AND u.id <> ? AND u.active = 1 AND u.role = 'admin'`,
          )
            .bind(affectedCompanyId, id)
            .first<{ count: number }>();
          const remainsInCompany = hasExplicitCompanyIds
            ? requestedCompanyIds.includes(affectedCompanyId)
            : true;
          const targetRemainsAdmin = remainsInCompany && role === "admin" && proposedActive === 1;
          if (!targetRemainsAdmin && !Number(otherAdmins?.count)) {
            throw new HttpError("Debe quedar al menos un administrador activo por empresa", 400);
          }
        }

        let credential = target.pin_hash;
        let mustChange = Number(target.must_change_password ?? 0);
        let issuedAt = target.temp_password_issued_at;
        let temporary_password: string | undefined;
        if (input.pin === "__regen_temp__") {
          temporary_password = generateTemporaryPassword();
          credential = await hashCredential(temporary_password);
          mustChange = 1;
          issuedAt = new Date().toISOString();
        } else if (typeof input.pin === "string" && input.pin.trim()) {
          const pinOk = /^\d{4,8}$/.test(input.pin.trim());
          const pwErr = permanentPasswordError(input.pin);
          if (!pinOk && pwErr) throw new HttpError(pwErr, 400);
          credential = await hashCredential(input.pin);
          mustChange = 0;
          issuedAt = null;
        }

        const nextPhone = input.phone !== undefined ? String(input.phone ?? "").trim() : String(target.phone ?? "");
        const nextAvatar =
          input.avatar_data_url !== undefined ? String(input.avatar_data_url ?? "") : String(target.avatar_data_url ?? "");

        const statements: D1PreparedStatement[] = [
          env.DB.prepare(
            `UPDATE users
             SET username = ?, display_name = ?, phone = ?, avatar_data_url = ?, role = ?, active = ?,
                 pin_hash = ?, must_change_password = ?, temp_password_issued_at = ?
             WHERE id = ?`,
          ).bind(
            username,
            displayName,
            nextPhone,
            nextAvatar,
            role,
            proposedActive,
            credential,
            mustChange,
            issuedAt,
            id,
          ),
        ];

        if (hasExplicitCompanyIds) {
          for (const chunk of chunkArray(actorAvailableIds, 50)) {
            const placeholders = chunk.map(() => "?").join(",");
            statements.push(
              env.DB.prepare(
                `DELETE FROM company_members WHERE user_id = ? AND company_id IN (${placeholders})`,
              ).bind(id, ...chunk),
            );
          }
          for (const cid of requestedCompanyIds) {
            statements.push(
              env.DB.prepare(
                `INSERT INTO company_members (company_id, user_id, role)
                 VALUES (?, ?, ?)
                 ON CONFLICT(company_id, user_id) DO UPDATE SET role = excluded.role`,
              ).bind(cid, id, role),
            );
          }
        } else {
          // Preserve memberships in other companies when input.company_ids is omitted.
          statements.push(
            env.DB.prepare(
              `INSERT INTO company_members (company_id, user_id, role)
               VALUES (?, ?, ?)
               ON CONFLICT(company_id, user_id) DO UPDATE SET role = excluded.role`,
            ).bind(activeCompanyId, id, role),
          );
        }

        await env.DB.batch(statements);
        await applyProjectClientAccess(env, id, role, validatedProjectIds);
        const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
        const res: CreateUserResult = {
          user: publicUser(
            updated!,
            hasExplicitCompanyIds ? requestedCompanyIds : undefined,
            role === "cliente" ? validatedProjectIds : undefined,
          ),
          ...(temporary_password ? { temporary_password } : {}),
        };
        return json(res);
      }

      const temporary_password = generateTemporaryPassword();
      const issuedAt = new Date().toISOString();
      const created = await env.DB.prepare(
        `INSERT INTO users (
           username, display_name, phone, avatar_data_url, role, pin_hash,
           active, must_change_password, temp_password_issued_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      )
        .bind(
          username,
          displayName,
          String(input.phone ?? "").trim(),
          String(input.avatar_data_url ?? ""),
          role,
          await hashCredential(temporary_password),
          input.active === false ? 0 : 1,
          issuedAt,
        )
        .run();
      const userId = Number(created.meta.last_row_id);
      const targetCompanies = hasExplicitCompanyIds ? requestedCompanyIds : [activeCompanyId];
      await env.DB.batch(
        targetCompanies.map((cid) =>
          env.DB.prepare(
            `INSERT INTO company_members (company_id, user_id, role)
             VALUES (?, ?, ?)
             ON CONFLICT(company_id, user_id) DO UPDATE SET role = excluded.role`,
          ).bind(cid, userId, role),
        ),
      );
      await applyProjectClientAccess(env, userId, role, validatedProjectIds);
      const createdUser = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first<UserRow>();
      const res: CreateUserResult = {
        user: publicUser(
          createdUser!,
          hasExplicitCompanyIds ? requestedCompanyIds : undefined,
          role === "cliente" ? validatedProjectIds : undefined,
        ),
        temporary_password,
      };
      return json(res);
    }

    case "change_own_pin": {
      const current = String(args.current_pin ?? "");
      const next = String(args.new_pin ?? "");
      const stored = await env.DB.prepare("SELECT pin_hash FROM users WHERE id = ?")
        .bind(session.rawUser.id)
        .first<{ pin_hash: string }>();
      if (!stored || !(await verifyCredential(current, stored.pin_hash))) {
        throw new HttpError("Contraseña actual incorrecta", 401);
      }
      if (!/^\d{4,8}$/.test(next.trim()) && permanentPasswordError(next)) {
        throw new HttpError(permanentPasswordError(next)!, 400);
      }
      await env.DB.prepare(
        "UPDATE users SET pin_hash = ?, must_change_password = 0, temp_password_issued_at = NULL WHERE id = ?",
      )
        .bind(await hashCredential(next), session.rawUser.id)
        .run();
      return json(null);
    }

    case "complete_forced_password_change": {
      const current = String(args.current_password ?? "");
      const next = String(args.new_password ?? "");
      const stored = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
        .bind(session.rawUser.id)
        .first<UserRow & { pin_hash: string }>();
      if (!stored?.must_change_password) {
        throw new HttpError("No hay cambio de contraseña pendiente", 400);
      }
      const issuedAt = stored.temp_password_issued_at ? Date.parse(stored.temp_password_issued_at) : Number.NaN;
      if (!Number.isFinite(issuedAt) || Date.now() - issuedAt > 24 * 60 * 60 * 1000) {
        throw new HttpError("La contraseña temporal ha caducado. Contacta al administrador.", 401);
      }
      if (!(await verifyCredential(current, stored.pin_hash))) {
        throw new HttpError("Contraseña temporal incorrecta", 401);
      }
      const invalid = permanentPasswordError(next);
      if (invalid) throw new HttpError(invalid, 400);
      if (next.trim() === current.trim()) {
        throw new HttpError("La nueva contraseña debe ser distinta a la temporal", 400);
      }
      await env.DB.prepare(
        "UPDATE users SET pin_hash = ?, must_change_password = 0, temp_password_issued_at = NULL WHERE id = ?",
      )
        .bind(await hashCredential(next), session.rawUser.id)
        .run();
      const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ?")
        .bind(session.rawUser.id)
        .first<UserRow>();
      return json(publicUser(updated!));
    }

    case "get_settings": {
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      return json(await readSettings(env.DB, companyId, env));
    }

    case "update_settings": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const partial = (args.partial ?? {}) as Record<string, unknown>;
      const permitted = [
        "shop_name",
        "ollama_model",
        "ollama_url",
        "ai_provider",
        "openai_model",
        "openai_base_url",
        "openai_oauth_client_id",
        "default_vat",
        "idle_timeout_minutes",
        "last_backup_at",
        "monthly_economic_goals",
        "company_financing",
      ] as const;

      for (const key of permitted) {
        if (!(key in partial) || partial[key] === undefined) continue;
        const rawValue = partial[key];

        if (key === "idle_timeout_minutes") {
          const n = Number(rawValue);
          if (!Number.isInteger(n) || n < 0 || n > 480) {
            throw new HttpError("El bloqueo automático debe estar entre 0 y 480 minutos", 400);
          }
          await writeSetting(env.DB, companyId, key, String(n));
          continue;
        }
        if (key === "default_vat") {
          const n = Number(rawValue);
          if (!isVatRate(n)) throw new HttpError("IVA por defecto no válido", 400);
          await writeSetting(env.DB, companyId, key, String(n));
          continue;
        }
        if (key === "ai_provider") {
          const val = String(rawValue ?? "").trim().toLowerCase();
          if (val !== "auto" && val !== "openai_oauth" && val !== "openai" && val !== "ollama") {
            throw new HttpError("Proveedor de IA no válido", 400);
          }
          await writeSetting(env.DB, companyId, key, val);
          continue;
        }
        if (key === "openai_oauth_client_id") {
          await writeSetting(env.DB, companyId, key, String(rawValue ?? "").trim());
          continue;
        }
        if (key === "openai_base_url") {
          const rawUrl = String(rawValue ?? "").trim();
          try {
            const clean = rawUrl ? sanitizeAiBaseUrl(rawUrl, DEFAULT_OPENAI_BASE_URL) : "";
            await writeSetting(env.DB, companyId, key, clean);
          } catch (cause) {
            throw new HttpError(cause instanceof Error ? cause.message : "URL de OpenAI no válida", 400);
          }
          continue;
        }
        if (key === "ollama_url") {
          const rawUrl = String(rawValue ?? "").trim();
          try {
            const clean = rawUrl ? sanitizeAiBaseUrl(rawUrl, "", { allowHttp: true }) : "";
            await writeSetting(env.DB, companyId, key, clean);
          } catch (cause) {
            throw new HttpError(cause instanceof Error ? cause.message : "URL de Ollama no válida", 400);
          }
          continue;
        }
        if (key === "monthly_economic_goals" || key === "company_financing") {
          await writeSetting(env.DB, companyId, key, JSON.stringify(rawValue ?? {}));
          continue;
        }
        if (key === "shop_name") {
          const shopName = String(rawValue ?? "").trim();
          await env.DB.prepare("UPDATE companies SET trade_name = ? WHERE id = ? AND active = 1")
            .bind(shopName, companyId)
            .run();
          await writeSetting(env.DB, companyId, key, shopName);
          continue;
        }
        await writeSetting(env.DB, companyId, key, rawValue == null ? "" : String(rawValue));
      }

      return json(await readSettings(env.DB, companyId, env));
    }

    case "list_employees": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const pageArgs = parsePaginationArgs(args);

      const fetchEmployeesPage = async (
        cursor: string | null,
        limit: number,
      ): Promise<PaginatedResult<Employee>> => {
        const decoded = decodeCursor<{ status?: unknown; last_name?: unknown; first_name?: unknown; id?: unknown }>(cursor);
        const clauses = ["company_id = ?"];
        const params: unknown[] = [companyId];
        if (
          decoded &&
          typeof decoded.status === "string" &&
          typeof decoded.last_name === "string" &&
          typeof decoded.first_name === "string" &&
          Number.isInteger(Number(decoded.id))
        ) {
          clauses.push(
            "(status > ? OR (status = ? AND (last_name > ? OR (last_name = ? AND (first_name > ? OR (first_name = ? AND id > ?))))))",
          );
          params.push(
            decoded.status,
            decoded.status,
            decoded.last_name,
            decoded.last_name,
            decoded.first_name,
            decoded.first_name,
            Number(decoded.id),
          );
        }
        params.push(limit + 1);
        const rows = await env.DB.prepare(
          `SELECT id, company_id, user_id, first_name, last_name, tax_id, social_security_number,
                  email, phone, position, contract_type, work_schedule, collective_agreement,
                  professional_group, start_date, end_date, annual_gross_cents, payments_per_year,
                  iban, status, notes, documents, created_at, updated_at
           FROM employees
           WHERE ${clauses.join(" AND ")}
           ORDER BY status ASC, last_name ASC, first_name ASC, id ASC
           LIMIT ?`,
        )
          .bind(...params)
          .all<Record<string, unknown>>();
        const hasMore = rows.results.length > limit;
        const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
        const last = slice[slice.length - 1];
        const nextCursor =
          hasMore && last
            ? encodeCursor({
                status: String(last.status ?? ""),
                last_name: String(last.last_name ?? ""),
                first_name: String(last.first_name ?? ""),
                id: Number(last.id),
              })
            : null;
        return {
          items: slice.map(formatEmployeeRow),
          next_cursor: nextCursor,
          has_more: hasMore,
        };
      };

      if (pageArgs.paginated) {
        return json(await fetchEmployeesPage(pageArgs.cursor, pageArgs.limit));
      }
      return json(await collectAllKeysetPages(fetchEmployeesPage));
    }

    case "upsert_employee": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const input = (args.input ?? {}) as Record<string, unknown>;
      const firstName = String(input.first_name ?? "").trim();
      const lastName = String(input.last_name ?? "").trim();
      if (!firstName || !lastName) {
        throw new HttpError("Nombre y apellidos son obligatorios", 400);
      }
      const rawUserId = input.user_id ? Number(input.user_id) : 0;
      if (input.user_id && (!Number.isInteger(rawUserId) || rawUserId <= 0)) {
        throw new HttpError("El usuario asignado no es válido", 400);
      }
      const userId = rawUserId > 0 ? rawUserId : null;
      if (userId != null) {
        const member = await env.DB.prepare("SELECT 1 FROM company_members WHERE company_id = ? AND user_id = ?")
          .bind(companyId, userId)
          .first();
        if (!member) throw new HttpError("El usuario no pertenece a esta empresa", 400);
      }
      const status = ["active", "leave", "ended"].includes(String(input.status)) ? String(input.status) : "active";
      const paymentsPerYear = [12, 14].includes(Number(input.payments_per_year))
        ? Number(input.payments_per_year)
        : 12;
      const annualGrossCents = Math.max(0, Math.round(Number(input.annual_gross_cents ?? 0) || 0));
      const documents = JSON.stringify(Array.isArray(input.documents) ? input.documents : []);
      const startDate = input.start_date ? String(input.start_date) : null;
      const endDate = input.end_date ? String(input.end_date) : null;

      let empId: number;
      if (input.id) {
        empId = Number(input.id);
        const res = await env.DB.prepare(
          `UPDATE employees
           SET user_id = ?, first_name = ?, last_name = ?, tax_id = ?, social_security_number = ?,
               email = ?, phone = ?, position = ?, contract_type = ?, work_schedule = ?,
               collective_agreement = ?, professional_group = ?, start_date = ?, end_date = ?,
               annual_gross_cents = ?, payments_per_year = ?, iban = ?, status = ?, notes = ?,
               documents = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND company_id = ?`,
        )
          .bind(
            userId,
            firstName,
            lastName,
            String(input.tax_id ?? "").trim(),
            String(input.social_security_number ?? "").trim(),
            String(input.email ?? "").trim(),
            String(input.phone ?? "").trim(),
            String(input.position ?? "").trim(),
            String(input.contract_type ?? "").trim(),
            String(input.work_schedule ?? "").trim(),
            String(input.collective_agreement ?? "").trim(),
            String(input.professional_group ?? "").trim(),
            startDate,
            endDate,
            annualGrossCents,
            paymentsPerYear,
            String(input.iban ?? "").trim(),
            status,
            String(input.notes ?? ""),
            documents,
            empId,
            companyId,
          )
          .run();
        if (!res.meta.changes) throw new HttpError("Empleado no encontrado", 404);
      } else {
        const res = await env.DB.prepare(
          `INSERT INTO employees (
             company_id, user_id, first_name, last_name, tax_id, social_security_number,
             email, phone, position, contract_type, work_schedule, collective_agreement,
             professional_group, start_date, end_date, annual_gross_cents, payments_per_year,
             iban, status, notes, documents
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            companyId,
            userId,
            firstName,
            lastName,
            String(input.tax_id ?? "").trim(),
            String(input.social_security_number ?? "").trim(),
            String(input.email ?? "").trim(),
            String(input.phone ?? "").trim(),
            String(input.position ?? "").trim(),
            String(input.contract_type ?? "").trim(),
            String(input.work_schedule ?? "").trim(),
            String(input.collective_agreement ?? "").trim(),
            String(input.professional_group ?? "").trim(),
            startDate,
            endDate,
            annualGrossCents,
            paymentsPerYear,
            String(input.iban ?? "").trim(),
            status,
            String(input.notes ?? ""),
            documents,
          )
          .run();
        empId = Number(res.meta.last_row_id);
      }
      const row = await env.DB.prepare("SELECT * FROM employees WHERE id = ? AND company_id = ?")
        .bind(empId, companyId)
        .first<Record<string, unknown>>();
      return json(formatEmployeeRow(row!));
    }

    case "list_payrolls": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const employeeId = args.employee_id == null ? null : Number(args.employee_id);
      const pageArgs = parsePaginationArgs(args);

      const fetchPayrollsPage = async (
        cursor: string | null,
        limit: number,
      ): Promise<PaginatedResult<Payroll>> => {
        const decoded = decodeCursor<{ period?: unknown; id?: unknown }>(cursor);
        const clauses = ["company_id = ?"];
        const params: unknown[] = [companyId];
        if (employeeId) {
          clauses.push("employee_id = ?");
          params.push(employeeId);
        }
        if (decoded && typeof decoded.period === "string" && Number.isInteger(Number(decoded.id))) {
          clauses.push("(period < ? OR (period = ? AND id < ?))");
          params.push(decoded.period, decoded.period, Number(decoded.id));
        }
        params.push(limit + 1);
        const rows = await env.DB.prepare(
          `SELECT id, company_id, employee_id, period, gross_cents, employee_ss_cents, irpf_cents,
                  other_deductions_cents, net_cents, employer_ss_cents, total_cost_cents, status,
                  document_name, document_url, paid_at, cash_movement_id, notes, created_at, updated_at
           FROM payrolls
           WHERE ${clauses.join(" AND ")}
           ORDER BY period DESC, id DESC
           LIMIT ?`,
        )
          .bind(...params)
          .all<Record<string, unknown>>();
        const hasMore = rows.results.length > limit;
        const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
        const last = slice[slice.length - 1];
        const nextCursor =
          hasMore && last
            ? encodeCursor({ period: String(last.period ?? ""), id: Number(last.id) })
            : null;
        return {
          items: slice.map(formatPayrollRow),
          next_cursor: nextCursor,
          has_more: hasMore,
        };
      };

      if (pageArgs.paginated) {
        return json(await fetchPayrollsPage(pageArgs.cursor, pageArgs.limit));
      }
      return json(await collectAllKeysetPages(fetchPayrollsPage));
    }

    case "upsert_payroll": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const input = (args.input ?? {}) as Record<string, unknown>;
      const period = String(input.period ?? "");
      if (!/^\d{4}-\d{2}$/.test(period)) {
        throw new HttpError("Periodo de nómina no válido", 400);
      }
      const employeeId = Number(input.employee_id);
      const emp = await env.DB.prepare("SELECT id FROM employees WHERE id = ? AND company_id = ?")
        .bind(employeeId, companyId)
        .first<{ id: number }>();
      if (!emp) throw new HttpError("Empleado no encontrado", 404);

      const n = (v: unknown) => Math.max(0, Math.round(Number(v ?? 0) || 0));
      const gross = n(input.gross_cents);
      const ess = n(input.employee_ss_cents);
      const irpf = n(input.irpf_cents);
      const other = n(input.other_deductions_cents);
      const net = input.net_cents === undefined ? Math.max(0, gross - ess - irpf - other) : n(input.net_cents);
      const employer = n(input.employer_ss_cents);
      const total = input.total_cost_cents === undefined ? gross + employer : n(input.total_cost_cents);
      const status = ["draft", "reviewed", "paid", "cancelled"].includes(String(input.status))
        ? String(input.status)
        : "draft";
      const docName = String(input.document_name ?? "");
      const docUrl = String(input.document_url ?? "");
      const paidAt = input.paid_at ? String(input.paid_at) : null;
      const cashMovementId = input.cash_movement_id == null ? null : Number(input.cash_movement_id);
      const notes = String(input.notes ?? "");

      let payrollId: number;
      if (input.id) {
        payrollId = Number(input.id);
        const res = await env.DB.prepare(
          `UPDATE payrolls
           SET period = ?, gross_cents = ?, employee_ss_cents = ?, irpf_cents = ?,
               other_deductions_cents = ?, net_cents = ?, employer_ss_cents = ?,
               total_cost_cents = ?, status = ?, document_name = ?, document_url = ?,
               paid_at = ?, cash_movement_id = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND employee_id = ? AND company_id = ?`,
        )
          .bind(
            period,
            gross,
            ess,
            irpf,
            other,
            net,
            employer,
            total,
            status,
            docName,
            docUrl,
            paidAt,
            cashMovementId,
            notes,
            payrollId,
            employeeId,
            companyId,
          )
          .run();
        if (!res.meta.changes) throw new HttpError("Nómina no encontrada", 404);
      } else {
        await env.DB.prepare(
          `INSERT INTO payrolls (
             company_id, employee_id, period, gross_cents, employee_ss_cents, irpf_cents,
             other_deductions_cents, net_cents, employer_ss_cents, total_cost_cents,
             status, document_name, document_url, paid_at, cash_movement_id, notes
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(company_id, employee_id, period) DO UPDATE SET
             gross_cents = excluded.gross_cents,
             employee_ss_cents = excluded.employee_ss_cents,
             irpf_cents = excluded.irpf_cents,
             other_deductions_cents = excluded.other_deductions_cents,
             net_cents = excluded.net_cents,
             employer_ss_cents = excluded.employer_ss_cents,
             total_cost_cents = excluded.total_cost_cents,
             status = excluded.status,
             document_name = excluded.document_name,
             document_url = excluded.document_url,
             paid_at = excluded.paid_at,
             cash_movement_id = excluded.cash_movement_id,
             notes = excluded.notes,
             updated_at = CURRENT_TIMESTAMP`,
        )
          .bind(
            companyId,
            employeeId,
            period,
            gross,
            ess,
            irpf,
            other,
            net,
            employer,
            total,
            status,
            docName,
            docUrl,
            paidAt,
            cashMovementId,
            notes,
          )
          .run();
        const saved = await env.DB.prepare(
          "SELECT id FROM payrolls WHERE company_id = ? AND employee_id = ? AND period = ?",
        )
          .bind(companyId, employeeId, period)
          .first<{ id: number }>();
        payrollId = Number(saved!.id);
      }
      const row = await env.DB.prepare("SELECT * FROM payrolls WHERE id = ? AND company_id = ?")
        .bind(payrollId, companyId)
        .first<Record<string, unknown>>();
      return json(formatPayrollRow(row!));
    }

    case "reset_demo": {
      requireAdmin(session.rawUser);
      if (env.ALLOW_DEMO_RESET !== "1") {
        throw new HttpError(
          "Restaurar demo está desactivado en producción; no se pueden borrar datos de la base de datos.",
          403,
        );
      }
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      await env.DB.batch([
        env.DB.prepare(
          "DELETE FROM sale_lines WHERE sale_id IN (SELECT id FROM sales WHERE company_id = ?)",
        ).bind(companyId),
        env.DB.prepare("DELETE FROM cash_movements WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM sales WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM stock_movements WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM inventory_movements WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM stock_balances WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM products WHERE company_id = ?").bind(companyId),
        env.DB.prepare("DELETE FROM customers WHERE company_id = ?").bind(companyId),
      ]);
      const demoProducts = [
        ["CAF-001", "Café de especialidad 250g", "Tueste medio, origen Colombia", "Alimentación", 40, 10, 450, 990, 10],
        ["LIB-021", "Libro de cocina mediterránea", "Edición tapa blanda", "Libros", 12, 5, 900, 1890, 4],
        ["TEC-110", "Auriculares Bluetooth", "Cancelación de ruido", "Tecnología", 8, 4, 2500, 4990, 21],
        ["ALI-050", "Miel artesanal 500g", "Producción local", "Alimentación", 3, 6, 350, 750, 10],
      ] as const;
      await env.DB.batch([
        ...demoProducts.map((p) =>
          env.DB.prepare(
            "INSERT INTO products (company_id, sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
          ).bind(companyId, ...p),
        ),
        env.DB.prepare(
          "INSERT INTO customers (company_id, name, email, phone, nif, notes) VALUES (?, 'Cliente contado', '', '', '', 'Cliente genérico')",
        ).bind(companyId),
      ]);
      const defaultLocId = await ensureDefaultLocation(env, companyId);
      if (defaultLocId != null) {
        const seededProducts = await queryPagedById<{ id: number; stock: number }>((afterId, limit) =>
          env.DB.prepare(
            "SELECT id, stock FROM products WHERE company_id = ? AND stock > 0 AND id > ? ORDER BY id ASC LIMIT ?",
          ).bind(companyId, afterId, limit),
        );
        if (seededProducts.length > 0) {
          for (const batch of chunkArray(seededProducts, 50)) {
            await env.DB.batch(
              batch.map((sp) =>
                env.DB.prepare(
                  `INSERT INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available, updated_at)
                   VALUES (?, ?, ?, ?, 0, 0, 0, ?, CURRENT_TIMESTAMP)
                   ON CONFLICT(company_id, product_id, location_id) DO UPDATE SET
                     on_hand = excluded.on_hand,
                     available = excluded.available,
                     updated_at = CURRENT_TIMESTAMP`,
                ).bind(companyId, Number(sp.id), defaultLocId, Number(sp.stock), Number(sp.stock)),
              ),
            );
          }
        }
      }
      return json(null);
    }

    case "export_backup": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      return json(await exportCompanyBackup(env, companyId));
    }

    case "pre_migration_backup": {
      requireAdmin(session.rawUser);
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const full = await exportCompanyBackup(env, companyId);
      const reason = String(args.reason ?? "manual");
      return json(await createPreMigrationBackup(full.payload, reason));
    }

    case "restore_backup": {
      requireAdmin(session.rawUser);
      const v = await validateBackup(args.raw);
      if (!v.ok) throw new HttpError(v.error, 400);
      const p = v.envelope.payload as { backend?: string; products?: unknown[] } | null;
      if (p && (p.backend === "postgres" || p.backend === "d1") && Array.isArray(p.products)) {
        throw new HttpError(
          "Restauración completa desde UI desactivada por seguridad. Usa Wrangler D1 backup/export o un runbook admin.",
          400,
        );
      }
      const companyId = await requireActiveCompany(env, session.rawUser, session.token);
      const imported = await importLocalBackup(
        env,
        (v.envelope.payload ?? {}) as Record<string, unknown>,
        companyId,
        Number(session.rawUser.id),
      );
      return json({ imported });
    }

    default:
      return null;
  }
}
