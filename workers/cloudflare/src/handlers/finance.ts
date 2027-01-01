import {
  decryptOAuthPayload,
  encryptOAuthPayload,
} from "../../../../src/lib/ai/oauth-crypto";
import {
  refreshOpenAiToken,
  type OpenAiOAuthCredential,
} from "../../../../src/lib/ai/openai-oauth";
import {
  buildInvoiceFromSale,
  buildManualInvoice,
  buildRectifyingInvoice,
} from "../../../../src/lib/invoicing/invoice";
import { remainingLineAmounts } from "../../../../src/lib/sales/partial-return";
import { buildModel303Draft } from "../../../../src/lib/taxes/model303";
import { deriveTaxModels, normalizeTaxSetup } from "../../../../src/lib/taxes/models";
import type {
  Budget,
  BudgetInput,
  BudgetLine,
  BudgetStatus,
  Customer,
  ExpenseAttachment,
  ExpenseDocument,
  ExpensePayment,
  ExpensePaymentInput,
  ExpenseSource,
  ExpenseStatus,
  FiscalEntityType,
  FiscalPeriod,
  FiscalProfile,
  FiscalRegime,
  FiscalTaxSetup,
  Invoice,
  InvoiceInput,
  InvoiceKind,
  InvoiceLine,
  InvoicePayment,
  InvoicePaymentInput,
  InvoiceStatus,
  Model303Draft,
  Sale,
  SaleLine,
  VatBucket,
  VatSummary,
  VerifactuMode,
  VerifactuRecord,
  VerifactuRecordStatus,
  VerifactuRecordType,
} from "../../../../src/lib/types";
import { isVatRate, VAT_RATES, type VatRate } from "../../../../src/lib/vat";
import {
  createVerifactuRecord,
  verifyVerifactuChain as verifyVerifactuRecordsChain,
} from "../../../../src/lib/verifactu/records";
import {
  assertRpcAccess,
  collectAllKeysetPages,
  decodeCursor,
  decryptSecret,
  encodeCursor,
  extractExpenseFromImage,
  formatCompanyRow,
  HttpError,
  MAX_PAGE_LIMIT,
  oauthMasterKey,
  type PaginatedResult,
  parseJsonArray,
  parseJsonObject,
  parsePaginationArgs,
  readSettings,
  requireActiveCompany,
  requireAdmin,
  requireAuth,
  sha256Hex,
  toIso,
} from "../db";
import type {
  AuthenticatedSession,
  CompanyRow,
  D1Database,
  D1PreparedStatement,
  Env,
  RpcContext,
} from "../types";

const EXPENSE_DOC_COLUMNS = `id, company_id, status, kind, title, supplier_name, supplier_tax_id,
  invoice_number, issued_at, accounting_date, deductible, deduction_period, due_at, project_id,
  category, base_cents, vat_rate, vat_cents, withholding_cents, total_cents, paid_cents,
  payment_status, currency, notes, attachments, source, source_phone, ocr_confidence,
  created_by, created_at, updated_at, approved_at`;

const EXPENSE_DOC_LITE_COLUMNS = `id, company_id, status, kind, title, supplier_name, supplier_tax_id,
  invoice_number, issued_at, accounting_date, deductible, deduction_period, due_at, project_id,
  category, base_cents, vat_rate, vat_cents, withholding_cents, total_cents, paid_cents,
  payment_status, currency, notes, source, source_phone, ocr_confidence,
  created_by, created_at, updated_at, approved_at`;

const INVOICE_COLUMNS = `id, company_id, sale_id, project_id, rectifies_invoice_id, series, number,
  kind, status, issued_at, operation_date, due_at, seller_legal_name, seller_nif, seller_trade_name,
  customer_id, customer_name, customer_nif, customer_email, lines, base_cents, vat_cents,
  irpf_rate, irpf_cents, total_cents, paid_cents, payment_status, notes, created_by,
  created_at, updated_at`;

const BUDGET_COLUMNS = `id, company_id, series, number, status, operation_date, due_at, customer_id,
  customer_name, customer_nif, customer_email, project_explanation, lines, global_discount_type,
  global_discount_value, discount_cents, base_cents, vat_cents, irpf_rate, irpf_cents,
  total_cents, payment_method, account, tags, notes, invoice_id, created_by,
  created_at, updated_at, accepted_at, rejected_at, converted_at`;

const VERIFACTU_COLUMNS = `id, company_id, invoice_id, record_type, issuer_nif, issuer_name,
  invoice_series, invoice_number, invoice_date, invoice_type, vat_cents, total_cents,
  previous_hash, hash, generated_at, mode, status, qr_url, payload_json, error`;

const FISCAL_PROFILE_COLUMNS = `company_id, invoice_series, regime, period, entity_type, tax_models,
  tax_setup, profile_completed, irpf_enabled, default_irpf_rate, sii_enabled, verifactu_mode,
  verifactu_software_id, verifactu_software_name, verifactu_software_version,
  verifactu_producer_name, verifactu_producer_nif, updated_at`;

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

export const FINANCE_COMMANDS: ReadonlySet<string> = new Set([
  "list_expense_documents",
  "upsert_expense_document",
  "reanalyze_expense_document",
  "approve_expense_document",
  "list_expense_payments",
  "add_expense_payment",
  "list_invoices",
  "issue_invoice",
  "cancel_invoice",
  "list_invoice_payments",
  "add_invoice_payment",
  "list_budgets",
  "get_budget",
  "upsert_budget",
  "update_budget_status",
  "convert_budget_to_invoice",
  "reopen_invoiced_budget",
  "delete_budget",
  "list_verifactu_records",
  "verify_verifactu_chain",
  "vat_summary",
  "list_fiscal_profiles",
  "upsert_fiscal_profile",
  "model303_draft",
]);

const ALLOWED_EXPENSE_STATUSES = new Set<ExpenseStatus>([
  "draft",
  "review",
  "approved",
  "paid",
  "rejected",
]);

const ALLOWED_EXPENSE_KINDS = new Set<ExpenseDocument["kind"]>([
  "ticket",
  "invoice",
  "simplified_invoice",
  "credit_note",
  "receipt",
]);

const ALLOWED_BUDGET_STATUSES = new Set<BudgetStatus>([
  "draft",
  "sent",
  "accepted",
  "rejected",
  "expired",
  "cancelled",
]);

const BUDGET_TRANSITIONS: Record<string, readonly string[]> = {
  draft: ["sent", "accepted", "rejected", "cancelled"],
  sent: ["accepted", "rejected", "expired", "cancelled"],
  accepted: [],
  rejected: [],
  expired: [],
  cancelled: [],
  invoiced: [],
};

const ALLOWED_PAYMENT_METHODS = new Set<InvoicePayment["method"]>([
  "cash",
  "bank_transfer",
  "card",
  "other",
]);

function toBoolean(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === "0" || normalized === "false") return false;
    return true;
  }
  return Boolean(value);
}

function normalizePaymentMethod(value: unknown): InvoicePayment["method"] {
  const raw = String(value ?? "bank_transfer").trim();
  return ALLOWED_PAYMENT_METHODS.has(raw as InvoicePayment["method"])
    ? (raw as InvoicePayment["method"])
    : "bank_transfer";
}

function formatExpenseDocument(r: Record<string, unknown>): ExpenseDocument {
  const vatNum = Number(r.vat_rate ?? 21);
  return {
    id: Number(r.id),
    company_id: Number(r.company_id),
    status: String(r.status ?? "review") as ExpenseStatus,
    kind: String(r.kind ?? "invoice") as ExpenseDocument["kind"],
    title: String(r.title ?? ""),
    supplier_name: String(r.supplier_name ?? ""),
    supplier_tax_id: String(r.supplier_tax_id ?? ""),
    invoice_number: String(r.invoice_number ?? ""),
    issued_at: toIso(r.issued_at) || null,
    accounting_date: toIso(r.accounting_date) || null,
    deductible: toBoolean(r.deductible, true),
    deduction_period:
      r.deduction_period == null || r.deduction_period === "" ? null : String(r.deduction_period),
    due_at: toIso(r.due_at) || null,
    project_id: r.project_id == null ? null : Number(r.project_id),
    category: String(r.category ?? "otros"),
    base_cents: Number(r.base_cents ?? 0),
    vat_rate: (isVatRate(vatNum) ? vatNum : 21) as VatRate,
    vat_cents: Number(r.vat_cents ?? 0),
    withholding_cents: Number(r.withholding_cents ?? 0),
    total_cents: Number(r.total_cents ?? 0),
    paid_cents: Number(r.paid_cents ?? 0),
    payment_status: String(r.payment_status ?? "pending") as ExpenseDocument["payment_status"],
    currency: String(r.currency ?? "EUR"),
    notes: String(r.notes ?? ""),
    attachments: parseJsonArray<ExpenseAttachment>(r.attachments, []),
    source: String(r.source ?? "manual") as ExpenseSource,
    source_phone: r.source_phone == null ? null : String(r.source_phone),
    ocr_confidence: r.ocr_confidence == null ? null : Number(r.ocr_confidence),
    created_by: Number(r.created_by ?? 0),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    approved_at: toIso(r.approved_at) || null,
  };
}

function formatFiscalProfile(r: Record<string, unknown>): FiscalProfile {
  const taxSetup = parseJsonObject<Partial<FiscalTaxSetup>>(r.tax_setup, {});
  const taxModelsRaw = parseJsonArray<unknown>(r.tax_models, []);
  return {
    company_id: Number(r.company_id),
    invoice_series: String(r.invoice_series ?? "F").trim().toUpperCase() || "F",
    regime: String(r.regime ?? "general") as FiscalRegime,
    period: String(r.period ?? "quarterly") as FiscalPeriod,
    entity_type: String(r.entity_type ?? "autonomo") as FiscalEntityType,
    tax_models: taxModelsRaw.map(String),
    tax_setup: normalizeTaxSetup(taxSetup),
    profile_completed: Boolean(r.profile_completed),
    irpf_enabled: Boolean(r.irpf_enabled),
    default_irpf_rate: Number(r.default_irpf_rate ?? 0),
    sii_enabled: Boolean(r.sii_enabled),
    verifactu_mode: String(r.verifactu_mode ?? "disabled") as VerifactuMode,
    verifactu_software_id: String(r.verifactu_software_id ?? "hexa-crm"),
    verifactu_software_name: String(r.verifactu_software_name ?? "Hexa CRM"),
    verifactu_software_version: String(r.verifactu_software_version ?? "0.3.2"),
    verifactu_producer_name: String(r.verifactu_producer_name ?? ""),
    verifactu_producer_nif: String(r.verifactu_producer_nif ?? ""),
    updated_at: toIso(r.updated_at),
  };
}

function formatInvoice(r: Record<string, unknown>): Invoice {
  return {
    id: Number(r.id),
    company_id: Number(r.company_id),
    sale_id: r.sale_id == null ? null : Number(r.sale_id),
    project_id: r.project_id == null ? null : Number(r.project_id),
    rectifies_invoice_id:
      r.rectifies_invoice_id == null ? null : Number(r.rectifies_invoice_id),
    series: String(r.series ?? "F"),
    number: String(r.number ?? ""),
    kind: String(r.kind ?? "complete") as InvoiceKind,
    status: String(r.status ?? "issued") as InvoiceStatus,
    issued_at: toIso(r.issued_at),
    operation_date: toIso(r.operation_date).slice(0, 10),
    due_at: toIso(r.due_at) || null,
    seller_legal_name: String(r.seller_legal_name ?? ""),
    seller_nif: String(r.seller_nif ?? ""),
    seller_trade_name: String(r.seller_trade_name ?? ""),
    customer_id: r.customer_id == null ? null : Number(r.customer_id),
    customer_name: String(r.customer_name ?? ""),
    customer_nif: String(r.customer_nif ?? ""),
    customer_email: String(r.customer_email ?? ""),
    lines: parseJsonArray<InvoiceLine>(r.lines, []),
    base_cents: Number(r.base_cents ?? 0),
    vat_cents: Number(r.vat_cents ?? 0),
    irpf_rate: Number(r.irpf_rate ?? 0),
    irpf_cents: Number(r.irpf_cents ?? 0),
    total_cents: Number(r.total_cents ?? 0),
    paid_cents: Number(r.paid_cents ?? 0),
    payment_status: String(r.payment_status ?? "pending") as Invoice["payment_status"],
    notes: String(r.notes ?? ""),
    created_by: Number(r.created_by ?? 0),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function formatBudget(r: Record<string, unknown>): Budget {
  return {
    id: Number(r.id),
    company_id: Number(r.company_id),
    series: String(r.series ?? "E"),
    number: String(r.number ?? ""),
    status: String(r.status ?? "draft") as BudgetStatus,
    operation_date: toIso(r.operation_date).slice(0, 10),
    due_at: r.due_at ? toIso(r.due_at).slice(0, 10) : null,
    customer_id: r.customer_id == null ? null : Number(r.customer_id),
    customer_name: String(r.customer_name ?? ""),
    customer_nif: String(r.customer_nif ?? ""),
    customer_email: String(r.customer_email ?? ""),
    project_explanation: String(r.project_explanation ?? ""),
    lines: parseJsonArray<BudgetLine>(r.lines, []),
    global_discount_type: r.global_discount_type === "amount" ? "amount" : "percent",
    global_discount_value: Number(r.global_discount_value ?? 0),
    discount_cents: Number(r.discount_cents ?? 0),
    base_cents: Number(r.base_cents ?? 0),
    vat_cents: Number(r.vat_cents ?? 0),
    irpf_rate: Number(r.irpf_rate ?? 0),
    irpf_cents: Number(r.irpf_cents ?? 0),
    total_cents: Number(r.total_cents ?? 0),
    payment_method: String(r.payment_method ?? ""),
    account: String(r.account ?? ""),
    tags: parseJsonArray<unknown>(r.tags, []).map(String),
    notes: String(r.notes ?? ""),
    invoice_id: r.invoice_id == null ? null : Number(r.invoice_id),
    created_by: Number(r.created_by ?? 0),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
    accepted_at: toIso(r.accepted_at) || null,
    rejected_at: toIso(r.rejected_at) || null,
    converted_at: toIso(r.converted_at) || null,
  };
}

function formatVerifactuRecord(row: Record<string, unknown>): VerifactuRecord {
  const payloadStr =
    typeof row.payload_json === "string"
      ? row.payload_json
      : JSON.stringify(parseJsonObject(row.payload_json, {}));
  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    invoice_id: Number(row.invoice_id),
    record_type: String(row.record_type) as VerifactuRecordType,
    issuer_nif: String(row.issuer_nif ?? ""),
    issuer_name: String(row.issuer_name ?? ""),
    invoice_series: String(row.invoice_series ?? ""),
    invoice_number: String(row.invoice_number ?? ""),
    invoice_date: String(row.invoice_date ?? "").slice(0, 10),
    invoice_type: String(row.invoice_type ?? ""),
    vat_cents: Number(row.vat_cents ?? 0),
    total_cents: Number(row.total_cents ?? 0),
    previous_hash: String(row.previous_hash ?? ""),
    hash: String(row.hash ?? ""),
    generated_at: toIso(row.generated_at),
    mode: String(row.mode ?? "disabled") as VerifactuMode,
    status: String(row.status ?? "generated") as VerifactuRecordStatus,
    qr_url: String(row.qr_url ?? ""),
    payload_json: payloadStr,
    error: row.error == null ? null : String(row.error),
  };
}

function formatInvoicePayment(row: Record<string, unknown>): InvoicePayment {
  return {
    id: Number(row.id),
    invoice_id: Number(row.invoice_id),
    company_id: Number(row.company_id),
    amount_cents: Number(row.amount_cents),
    paid_at: toIso(row.paid_at),
    method: normalizePaymentMethod(row.method),
    notes: String(row.notes ?? ""),
    created_by: Number(row.created_by),
  };
}

function formatExpensePayment(row: Record<string, unknown>): ExpensePayment {
  return {
    id: Number(row.id),
    expense_id: Number(row.expense_id),
    company_id: Number(row.company_id),
    amount_cents: Number(row.amount_cents),
    paid_at: toIso(row.paid_at),
    method: normalizePaymentMethod(row.method),
    notes: String(row.notes ?? ""),
    created_by: Number(row.created_by),
  };
}

function formatCustomerRow(row: Record<string, unknown>): Customer {
  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    name: String(row.name ?? ""),
    email: String(row.email ?? ""),
    phone: String(row.phone ?? ""),
    nif: String(row.nif ?? ""),
    notes: String(row.notes ?? ""),
    created_at: toIso(row.created_at),
  };
}

function wrapHelperError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(err instanceof Error ? err.message : String(err), 400);
  }
}

function normalizeBudgetLines(lines: BudgetInput["lines"]): BudgetLine[] {
  if (!Array.isArray(lines) || !lines.length) {
    throw new HttpError("El presupuesto debe tener al menos una línea", 400);
  }
  return lines.map((raw) => {
    const description = String(raw?.description ?? "").trim();
    const quantity = Number(raw?.quantity);
    const unit_price_cents = Math.round(Number(raw?.unit_price_cents));
    const vat_rate = Number(raw?.vat_rate);
    if (
      !description ||
      !Number.isFinite(quantity) ||
      quantity <= 0 ||
      !Number.isFinite(unit_price_cents) ||
      unit_price_cents < 0 ||
      !isVatRate(vat_rate)
    ) {
      throw new HttpError("Revisa las líneas, cantidades, importes e IVA del presupuesto", 400);
    }
    const original_base_cents = Math.round(quantity * unit_price_cents);
    const discount_type = raw?.discount_type === "amount" ? "amount" : "percent";
    const discount_value = Math.max(0, Number(raw?.discount_value ?? 0));
    if (!Number.isFinite(discount_value)) {
      throw new HttpError("El descuento de una línea no es válido", 400);
    }
    const requestedDiscount =
      discount_type === "percent"
        ? Math.round((original_base_cents * Math.min(100, discount_value)) / 100)
        : Math.round(discount_value * 100);
    const discount_cents = Math.min(original_base_cents, requestedDiscount);
    const base_cents = original_base_cents - discount_cents;
    const vat_cents = Math.round((base_cents * vat_rate) / 100);
    return {
      description,
      quantity,
      unit_price_cents,
      discount_type,
      discount_value,
      discount_cents,
      global_discount_cents: 0,
      original_base_cents,
      vat_rate,
      base_cents,
      vat_cents,
      total_cents: base_cents + vat_cents,
    };
  });
}

async function nextInvoiceNumber(
  db: D1Database,
  companyId: number,
  series: string,
  year: string,
): Promise<string> {
  const countRow = await db
    .prepare(
      "SELECT COUNT(*) AS count FROM invoices WHERE company_id = ? AND series = ? AND substr(issued_at, 1, 4) = ?",
    )
    .bind(companyId, series, year)
    .first<{ count: number }>();
  let seq = Number(countRow?.count ?? 0) + 1;
  while (true) {
    const candidate = `${year}-${String(seq).padStart(5, "0")}`;
    const existing = await db
      .prepare("SELECT id FROM invoices WHERE company_id = ? AND series = ? AND number = ? LIMIT 1")
      .bind(companyId, series, candidate)
      .first<{ id: number }>();
    if (!existing) return candidate;
    seq++;
  }
}

async function nextBudgetNumber(
  db: D1Database,
  companyId: number,
  series: string,
  year: string,
): Promise<string> {
  const nextYear = String(Number(year) + 1);
  const countRow = await db
    .prepare(
      "SELECT COUNT(*) AS count FROM budgets WHERE company_id = ? AND series = ? AND operation_date >= ? AND operation_date < ?",
    )
    .bind(companyId, series, `${year}-01-01`, `${nextYear}-01-01`)
    .first<{ count: number }>();
  let seq = Number(countRow?.count ?? 0) + 1;
  while (true) {
    const candidate = `${series}${year.slice(-2)}${String(seq).padStart(4, "0")}`;
    const existing = await db
      .prepare("SELECT id FROM budgets WHERE company_id = ? AND series = ? AND number = ? LIMIT 1")
      .bind(companyId, series, candidate)
      .first<{ id: number }>();
    if (!existing) return candidate;
    seq++;
  }
}

async function appendVerifactuRecord(
  db: D1Database,
  invoice: Invoice,
  profile: FiscalProfile | null,
  recordType: "alta" | "anulacion",
): Promise<void> {
  if (!profile || (profile.verifactu_mode ?? "disabled") === "disabled") return;
  const previousRow = await db
    .prepare("SELECT hash FROM verifactu_records WHERE company_id = ? ORDER BY id DESC LIMIT 1")
    .bind(invoice.company_id)
    .first<{ hash: string }>();
  const draft = wrapHelperError(() =>
    createVerifactuRecord({
      invoice,
      profile,
      recordType,
      previousHash: previousRow?.hash ?? "",
    }),
  );
  if (!draft) return;
  await db
    .prepare(
      `INSERT INTO verifactu_records (
         company_id, invoice_id, record_type, issuer_nif, issuer_name,
         invoice_series, invoice_number, invoice_date, invoice_type,
         vat_cents, total_cents, previous_hash, hash, generated_at,
         mode, status, qr_url, payload_json, error
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      draft.company_id,
      draft.invoice_id,
      draft.record_type,
      draft.issuer_nif,
      draft.issuer_name,
      draft.invoice_series,
      draft.invoice_number,
      draft.invoice_date.slice(0, 10),
      draft.invoice_type,
      draft.vat_cents,
      draft.total_cents,
      draft.previous_hash,
      draft.hash,
      draft.generated_at,
      draft.mode,
      draft.status,
      draft.qr_url,
      draft.payload_json,
      draft.error,
    )
    .run();
}

async function loadOptionalUserOAuthToken(
  env: Env,
  userId: number,
): Promise<string> {
  let row: Record<string, unknown> | null = null;
  try {
    row = await env.DB.prepare(
      "SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at FROM openai_oauth_connections WHERE user_id = ?",
    )
      .bind(userId)
      .first<Record<string, unknown>>();
  } catch {
    return "";
  }
  if (!row) return "";
  const masterKey = oauthMasterKey(env);
  if (!masterKey) return "";

  const cipherText = String(row.token_ciphertext ?? "").trim();
  if (!cipherText) return "";

  try {
    const rawJson = cipherText.startsWith("v1.")
      ? await decryptOAuthPayload(cipherText, masterKey)
      : await decryptSecret(cipherText, masterKey);
    const parsed = JSON.parse(rawJson) as OpenAiOAuthCredential;
    const refreshed = await refreshOpenAiToken({
      credential: parsed,
      clientSecret: env.OPENAI_OAUTH_CLIENT_SECRET,
    });
    if (
      refreshed.access_token !== parsed.access_token ||
      refreshed.expires_at !== parsed.expires_at
    ) {
      const nextCipher = cipherText.startsWith("v1.")
        ? await encryptOAuthPayload(JSON.stringify(refreshed), masterKey)
        : cipherText;
      if (nextCipher !== cipherText) {
        await env.DB.prepare(
          "UPDATE openai_oauth_connections SET token_ciphertext = ?, granted_scopes = ?, expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE user_id = ?",
        )
          .bind(nextCipher, refreshed.scope, refreshed.expires_at, userId)
          .run();
      }
    }
    return refreshed.access_token || "";
  } catch {
    return "";
  }
}

export async function upsertExpenseDocumentRecord(
  db: D1Database,
  companyId: number,
  actorId: number | null,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const title = String(input.title ?? "").trim();
  if (!title) {
    throw new HttpError("El título del gasto es obligatorio.", 400);
  }

  const id = input.id != null && Number(input.id) > 0 ? Number(input.id) : null;
  let existing: Record<string, unknown> | null = null;
  if (id !== null) {
    existing = await db
      .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
      .bind(id, companyId)
      .first<Record<string, unknown>>();
    if (!existing) {
      throw new HttpError("Gasto no encontrado.", 404);
    }
  }

  const kind = String(input.kind ?? existing?.kind ?? "invoice");
  if (!ALLOWED_EXPENSE_KINDS.has(kind as ExpenseDocument["kind"])) {
    throw new HttpError("Tipo de documento no válido.", 400);
  }

  const vatRate = Number(input.vat_rate ?? existing?.vat_rate ?? 21);
  if (!isVatRate(vatRate)) {
    throw new HttpError("El IVA debe ser 0%, 4%, 10% o 21%.", 400);
  }

  if (
    input.ocr_confidence !== undefined &&
    input.ocr_confidence !== null &&
    (!Number.isFinite(Number(input.ocr_confidence)) ||
      Number(input.ocr_confidence) < 0 ||
      Number(input.ocr_confidence) > 1)
  ) {
    throw new HttpError("La confianza OCR debe estar entre 0 y 1.", 400);
  }

  for (const [label, value] of [
    ["base", input.base_cents],
    ["IVA", input.vat_cents],
    ["retención", input.withholding_cents],
    ["total", input.total_cents],
  ] as const) {
    if (
      value !== undefined &&
      value !== null &&
      (!Number.isFinite(Number(value)) || Number(value) < 0)
    ) {
      throw new HttpError(`El importe de ${label} no puede ser negativo.`, 400);
    }
  }

  const projectId = input.project_id == null ? null : Number(input.project_id);
  if (projectId != null) {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new HttpError("El proyecto no pertenece a la empresa activa.", 400);
    }
    const projectRow = await db
      .prepare(
        "SELECT id FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
      )
      .bind(projectId, companyId, companyId)
      .first<{ id: number }>();
    if (!projectRow) {
      throw new HttpError("El proyecto no pertenece a la empresa activa.", 400);
    }
  }

  const status = String(input.status ?? existing?.status ?? "review");
  if (!ALLOWED_EXPENSE_STATUSES.has(status as ExpenseStatus)) {
    throw new HttpError("Estado de gasto no válido.", 400);
  }

  const attachmentsJson = JSON.stringify(
    input.attachments !== undefined
      ? Array.isArray(input.attachments)
        ? input.attachments
        : []
      : existing
        ? parseJsonArray(existing.attachments, [])
        : [],
  );

  const ocrConfidence =
    input.ocr_confidence !== undefined
      ? input.ocr_confidence === null
        ? null
        : Number(input.ocr_confidence)
      : existing?.ocr_confidence == null
        ? null
        : Number(existing.ocr_confidence);

  let targetId = id;
  if (existing && targetId !== null) {
    const issuedAt =
      input.issued_at !== undefined ? (input.issued_at || null) : (existing.issued_at ?? null);
    const accountingDate =
      input.accounting_date !== undefined
        ? (input.accounting_date || null)
        : input.issued_at !== undefined
          ? (input.issued_at || null)
          : (existing.accounting_date ?? null);
    const deductible =
      input.deductible !== undefined
        ? toBoolean(input.deductible, true)
          ? 1
          : 0
        : toBoolean(existing.deductible, true)
          ? 1
          : 0;
    const dueAt = input.due_at !== undefined ? (input.due_at || null) : (existing.due_at ?? null);
    const deductionPeriod =
      input.deduction_period !== undefined
        ? (input.deduction_period ?? null)
        : (existing.deduction_period ?? null);
    const baseCents = Math.round(Number(input.base_cents ?? existing.base_cents ?? 0));
    const vatCents = Math.round(Number(input.vat_cents ?? existing.vat_cents ?? 0));
    const withholdingCents = Math.round(
      Number(input.withholding_cents ?? existing.withholding_cents ?? 0),
    );
    const totalCents = Math.round(Number(input.total_cents ?? existing.total_cents ?? 0));

    await db
      .prepare(
        `UPDATE expense_documents
         SET status = ?, kind = ?, title = ?, supplier_name = ?, supplier_tax_id = ?,
             invoice_number = ?, issued_at = ?, accounting_date = ?, deductible = ?,
             deduction_period = ?, due_at = ?, project_id = ?, category = ?,
             base_cents = ?, vat_rate = ?, vat_cents = ?, withholding_cents = ?, total_cents = ?,
             currency = ?, notes = ?, attachments = ?, source = ?, source_phone = ?,
             ocr_confidence = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ?`,
      )
      .bind(
        status,
        kind,
        title,
        String(input.supplier_name ?? existing.supplier_name ?? ""),
        String(input.supplier_tax_id ?? existing.supplier_tax_id ?? ""),
        String(input.invoice_number ?? existing.invoice_number ?? ""),
        issuedAt,
        accountingDate,
        deductible,
        deductionPeriod,
        dueAt,
        projectId,
        String(input.category ?? existing.category ?? "otros"),
        baseCents,
        vatRate,
        vatCents,
        withholdingCents,
        totalCents,
        String(input.currency ?? existing.currency ?? "EUR"),
        String(input.notes ?? existing.notes ?? ""),
        attachmentsJson,
        String(input.source ?? existing.source ?? "manual"),
        input.source_phone !== undefined
          ? (input.source_phone ?? null)
          : (existing.source_phone ?? null),
        ocrConfidence,
        targetId,
        companyId,
      )
      .run();
  } else {
    const issuedAt = input.issued_at ? String(input.issued_at) : null;
    const accountingDate = input.accounting_date
      ? String(input.accounting_date)
      : issuedAt;
    const deductible = input.deductible !== false ? 1 : 0;
    const dueAt = input.due_at ? String(input.due_at) : null;
    const baseCents = Math.round(Number(input.base_cents ?? 0));
    const vatCents = Math.round(Number(input.vat_cents ?? 0));
    const withholdingCents = Math.round(Number(input.withholding_cents ?? 0));
    const totalCents = Math.round(Number(input.total_cents ?? 0));

    const insertRes = await db
      .prepare(
        `INSERT INTO expense_documents (
           company_id, status, kind, title, supplier_name, supplier_tax_id, invoice_number,
           issued_at, accounting_date, deductible, deduction_period, due_at, project_id,
           category, base_cents, vat_rate, vat_cents, withholding_cents, total_cents,
           currency, notes, attachments, source, source_phone, ocr_confidence, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        companyId,
        status,
        kind,
        title,
        String(input.supplier_name ?? ""),
        String(input.supplier_tax_id ?? ""),
        String(input.invoice_number ?? ""),
        issuedAt,
        accountingDate,
        deductible,
        input.deduction_period ?? null,
        dueAt,
        projectId,
        String(input.category ?? "otros"),
        baseCents,
        vatRate,
        vatCents,
        withholdingCents,
        totalCents,
        String(input.currency ?? "EUR"),
        String(input.notes ?? ""),
        attachmentsJson,
        String(input.source ?? "manual"),
        input.source_phone ?? null,
        ocrConfidence,
        actorId ?? 0,
      )
      .run();
    targetId = Number(insertRes.meta.last_row_id ?? 0);
  }

  const savedRow = await db
    .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
    .bind(targetId, companyId)
    .first<Record<string, unknown>>();
  if (!savedRow) {
    throw new HttpError("No se pudo recuperar el gasto guardado.", 500);
  }
  return formatExpenseDocument(savedRow);
}

async function listExpenseDocumentsPage(
  db: D1Database,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<ExpenseDocument>> {
  const decoded = decodeCursor(cursor, { created_at: "string", id: "positive_int" });
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded) {
    clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(decoded.created_at, decoded.created_at, decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT ${EXPENSE_DOC_COLUMNS}
       FROM expense_documents
       WHERE ${clauses.join(" AND ")}
       ORDER BY created_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ created_at: String(last.created_at ?? ""), id: Number(last.id) })
      : null;
  return {
    items: slice.map(formatExpenseDocument),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function reanalyzeExpenseDocument(
  env: Env,
  companyId: number,
  userId: number,
  id: number,
  signal?: AbortSignal,
): Promise<ExpenseDocument> {
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError("Documento no encontrado.", 404);
  }
  const row = await env.DB.prepare(
    "SELECT * FROM expense_documents WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!row) {
    throw new HttpError("Documento no encontrado.", 404);
  }
  const current = formatExpenseDocument(row);
  const attachment = current.attachments.find((item) => Boolean(item?.data_url));
  if (!attachment?.data_url) {
    throw new HttpError("El documento original no está disponible para volver a leerlo.", 400);
  }

  const [settings, oauthToken] = await Promise.all([
    readSettings(env.DB, companyId, env),
    loadOptionalUserOAuthToken(env, userId),
  ]);

  const vision = await extractExpenseFromImage(attachment.data_url, current.notes, {
    env,
    settings,
    openaiOAuthToken: oauthToken || undefined,
    signal,
  });

  const meaningful = Boolean(
    vision.supplier_name ||
      vision.invoice_number ||
      vision.issued_at ||
      vision.total_cents ||
      vision.base_cents,
  );
  if (!meaningful) {
    throw new HttpError("El modelo visual respondió, pero no pudo reconocer datos del documento.", 422);
  }

  const nextTitle = vision.title || current.title;
  const nextSupplierName = vision.supplier_name || current.supplier_name;
  const nextSupplierTaxId = vision.supplier_tax_id || current.supplier_tax_id;
  const nextInvoiceNumber = vision.invoice_number || current.invoice_number;
  const nextIssuedAt = vision.issued_at || current.issued_at;
  const nextAccountingDate = vision.issued_at || current.accounting_date || current.issued_at;
  const nextBaseCents = vision.base_cents || current.base_cents;
  const nextVatCents = vision.vat_cents || current.vat_cents;
  const nextTotalCents = vision.total_cents || current.total_cents;
  const nextNotes = vision.notes || current.notes;
  const nextConfidence = vision.ocr_confidence ?? current.ocr_confidence;

  await env.DB.prepare(
    `UPDATE expense_documents
     SET title = ?, supplier_name = ?, supplier_tax_id = ?, invoice_number = ?,
         issued_at = ?, accounting_date = ?, base_cents = ?, vat_cents = ?, total_cents = ?,
         notes = ?, ocr_confidence = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND company_id = ?`,
  )
    .bind(
      nextTitle,
      nextSupplierName,
      nextSupplierTaxId,
      nextInvoiceNumber,
      nextIssuedAt,
      nextAccountingDate,
      Math.round(Number(nextBaseCents ?? 0)),
      Math.round(Number(nextVatCents ?? 0)),
      Math.round(Number(nextTotalCents ?? 0)),
      nextNotes,
      nextConfidence == null ? null : Number(nextConfidence),
      id,
      companyId,
    )
    .run();

  const updated = await env.DB.prepare(
    "SELECT * FROM expense_documents WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!updated) {
    throw new HttpError("Documento no encontrado.", 404);
  }
  return formatExpenseDocument(updated);
}

async function approveExpenseDocument(
  db: D1Database,
  companyId: number,
  id: number,
): Promise<ExpenseDocument> {
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError("Gasto no encontrado.", 404);
  }
  const currentRow = await db
    .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!currentRow) {
    throw new HttpError("Gasto no encontrado.", 404);
  }
  const current = formatExpenseDocument(currentRow);
  if (current.status === "approved" || current.status === "paid") {
    return current;
  }
  if (current.status === "rejected") {
    throw new HttpError("No se puede aprobar un gasto rechazado.", 409);
  }

  const updateRes = await db
    .prepare(
      `UPDATE expense_documents
       SET status = 'approved', approved_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ? AND status = ?`,
    )
    .bind(id, companyId, current.status)
    .run();

  if (Number(updateRes.meta.changes ?? 0) !== 1) {
    const reread = await db
      .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
      .bind(id, companyId)
      .first<Record<string, unknown>>();
    if (reread && (reread.status === "approved" || reread.status === "paid")) {
      return formatExpenseDocument(reread);
    }
    throw new HttpError("No se pudo aprobar el gasto (estado modificado concurrentemente).", 409);
  }

  const occurredAt = current.issued_at || new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, occurred_at)
       VALUES (?, ?, 'expense', ?, ?, ?, ?)`,
    )
    .bind(
      companyId,
      current.project_id,
      current.total_cents,
      current.category,
      current.title,
      occurredAt,
    )
    .run();

  const updated = await db
    .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!updated) {
    throw new HttpError("Gasto no encontrado.", 404);
  }
  return formatExpenseDocument(updated);
}

async function listExpensePaymentsPage(
  db: D1Database,
  companyId: number,
  expenseId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<ExpensePayment>> {
  const decoded = decodeCursor(cursor, { paid_at: "string", id: "positive_int" });
  const clauses = ["expense_id = ?", "company_id = ?"];
  const params: unknown[] = [expenseId, companyId];
  if (decoded) {
    clauses.push("(paid_at < ? OR (paid_at = ? AND id < ?))");
    params.push(decoded.paid_at, decoded.paid_at, decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT id, expense_id, company_id, amount_cents, paid_at, method, notes, created_by
       FROM expense_payments
       WHERE ${clauses.join(" AND ")}
       ORDER BY paid_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ paid_at: String(last.paid_at ?? ""), id: Number(last.id) })
      : null;
  return {
    items: slice.map(formatExpensePayment),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

function normalizePaymentIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) {
    throw new HttpError("La clave de idempotencia supera el límite permitido", 400);
  }
  return trimmed;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /UNIQUE constraint failed|SQLITE_CONSTRAINT_UNIQUE|SQLITE_CONSTRAINT_PRIMARYKEY/i.test(msg);
}

async function findIdempotentPayment<T>(
  db: D1Database,
  companyId: number,
  operation: "invoice.payment" | "expense.payment",
  idempotencyKey: string,
  payloadHash: string,
  formatRow: (row: Record<string, unknown>) => T,
): Promise<T | null> {
  const prior = await db
    .prepare(
      "SELECT payload_hash, response_json FROM idempotency_keys WHERE company_id = ? AND operation = ? AND key = ?",
    )
    .bind(companyId, operation, idempotencyKey)
    .first<{ payload_hash: string; response_json: string }>();
  if (!prior) return null;
  if (prior.payload_hash !== payloadHash) {
    throw new HttpError("La clave de idempotencia ya se usó con otros datos de operación", 409);
  }
  return formatRow(JSON.parse(prior.response_json) as Record<string, unknown>);
}

async function addExpensePayment(
  db: D1Database,
  companyId: number,
  userId: number,
  input: ExpensePaymentInput,
): Promise<ExpensePayment> {
  const expenseId = Number(input?.expense_id);
  const amount = Math.round(Number(input?.amount_cents));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpError("El importe debe ser mayor que cero", 400);
  }
  const paidAt = input?.paid_at ? String(input.paid_at) : new Date().toISOString();
  const method = normalizePaymentMethod(input?.method);
  const notes = String(input?.notes ?? "");
  const idempotencyKey = normalizePaymentIdempotencyKey(input?.idempotency_key);
  const payloadHash = idempotencyKey
    ? await sha256Hex(
        JSON.stringify({
          expense_id: expenseId,
          amount_cents: amount,
          method,
          notes,
          paid_at: input?.paid_at ?? null,
        }),
      )
    : null;

  if (idempotencyKey && payloadHash) {
    const prior = await findIdempotentPayment(
      db,
      companyId,
      "expense.payment",
      idempotencyKey,
      payloadHash,
      formatExpensePayment,
    );
    if (prior) return prior;
  }

  const expenseRow = await db
    .prepare("SELECT * FROM expense_documents WHERE id = ? AND company_id = ?")
    .bind(expenseId, companyId)
    .first<Record<string, unknown>>();
  if (!expenseRow) {
    throw new HttpError("Factura recibida no encontrada", 404);
  }
  const expense = formatExpenseDocument(expenseRow);
  if (expense.status === "rejected") {
    throw new HttpError("No se puede pagar un documento rechazado", 409);
  }
  const prevPaid = expense.paid_cents ?? 0;
  if (amount > expense.total_cents - prevPaid) {
    throw new HttpError("El pago supera el importe pendiente", 409);
  }

  const paidCents = prevPaid + amount;
  const paymentStatus = paidCents >= expense.total_cents ? "paid" : "partial";
  const nextStatus = paidCents >= expense.total_cents ? "paid" : expense.status;

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE expense_documents
         SET paid_cents = ?, payment_status = ?, status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ? AND paid_cents = ? AND status <> 'rejected' AND paid_cents + ? <= total_cents`,
      )
      .bind(paidCents, paymentStatus, nextStatus, expense.id, companyId, prevPaid, amount),
    db
      .prepare(
        `INSERT INTO expense_payments (expense_id, company_id, amount_cents, paid_at, method, notes, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE changes() = 1`,
      )
      .bind(expense.id, companyId, amount, paidAt, method, notes, userId),
  ];

  if (idempotencyKey && payloadHash) {
    statements.push(
      db
        .prepare(
          `INSERT INTO idempotency_keys (company_id, operation, key, payload_hash, response_json)
           SELECT company_id, 'expense.payment', ?, ?,
             json_object(
               'id', id,
               'expense_id', expense_id,
               'company_id', company_id,
               'amount_cents', amount_cents,
               'paid_at', paid_at,
               'method', method,
               'notes', notes,
               'created_by', created_by
             )
           FROM expense_payments
           WHERE id = last_insert_rowid() AND company_id = ? AND changes() = 1`,
        )
        .bind(idempotencyKey, payloadHash, companyId),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, occurred_at)
         SELECT ?, ?, 'expense', ?, 'pago_factura_recibida', ?, ?
         WHERE changes() = 1`,
      )
      .bind(companyId, expense.project_id, amount, `Pago ${expense.title}`, paidAt),
  );

  let batchRes;
  try {
    batchRes = await db.batch(statements);
  } catch (err) {
    if (idempotencyKey && payloadHash && isUniqueConstraintError(err)) {
      const prior = await findIdempotentPayment(
        db,
        companyId,
        "expense.payment",
        idempotencyKey,
        payloadHash,
        formatExpensePayment,
      );
      if (prior) return prior;
    }
    throw err;
  }

  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    if (idempotencyKey && payloadHash) {
      const prior = await findIdempotentPayment(
        db,
        companyId,
        "expense.payment",
        idempotencyKey,
        payloadHash,
        formatExpensePayment,
      );
      if (prior) return prior;
    }
    throw new HttpError("El saldo pagado del gasto cambió concurrentemente", 409);
  }

  const paymentId = Number(batchRes[1]?.meta?.last_row_id ?? 0);
  const paymentRow = await db
    .prepare("SELECT * FROM expense_payments WHERE id = ? AND company_id = ?")
    .bind(paymentId, companyId)
    .first<Record<string, unknown>>();
  if (!paymentRow) {
    throw new HttpError("No se pudo recuperar el pago registrado", 500);
  }
  return formatExpensePayment(paymentRow);
}

async function listInvoicesPage(
  db: D1Database,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Invoice>> {
  const decoded = decodeCursor(cursor, { issued_at: "string", id: "positive_int" });
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded) {
    clauses.push("(issued_at < ? OR (issued_at = ? AND id < ?))");
    params.push(decoded.issued_at, decoded.issued_at, decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT ${INVOICE_COLUMNS}
       FROM invoices
       WHERE ${clauses.join(" AND ")}
       ORDER BY issued_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ issued_at: String(last.issued_at ?? ""), id: Number(last.id) })
      : null;
  return {
    items: slice.map(formatInvoice),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function issueInvoice(
  db: D1Database,
  companyId: number,
  userId: number,
  input: InvoiceInput,
): Promise<Invoice> {
  const projectId = input?.project_id == null ? null : Number(input.project_id);
  if (projectId != null) {
    if (!Number.isInteger(projectId) || projectId <= 0) {
      throw new HttpError("El proyecto de la factura no es válido.", 400);
    }
    const projectRow = await db
      .prepare(
        "SELECT id FROM work_projects WHERE id = ? AND company_id = ? AND project_type = 'client'",
      )
      .bind(projectId, companyId)
      .first<{ id: number }>();
    if (!projectRow) {
      throw new HttpError("El proyecto de la factura no es válido.", 400);
    }
  }

  if (input?.draft_id) {
    const draftRow = await db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(Number(input.draft_id), companyId)
      .first<Record<string, unknown>>();
    if (!draftRow) {
      throw new HttpError("Borrador no encontrado", 404);
    }
    const draft = formatInvoice(draftRow);
    if (draft.status !== "draft") {
      throw new HttpError("Solo se pueden modificar facturas en borrador", 409);
    }
    if (!input.lines?.length) {
      throw new HttpError("La factura debe tener al menos una línea", 400);
    }

    const [companyRow, customerRow, profileRow] = await Promise.all([
      db.prepare("SELECT * FROM companies WHERE id = ?").bind(companyId).first<CompanyRow>(),
      input.customer_id
        ? db
            .prepare("SELECT * FROM customers WHERE id = ? AND company_id = ?")
            .bind(Number(input.customer_id), companyId)
            .first<Record<string, unknown>>()
        : Promise.resolve(null),
      db
        .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
        .bind(companyId)
        .first<Record<string, unknown>>(),
    ]);
    if (!companyRow) {
      throw new HttpError("Empresa no encontrada", 404);
    }
    const company = formatCompanyRow(companyRow);
    const profile = profileRow ? formatFiscalProfile(profileRow) : null;
    const customer: Customer | null = customerRow
      ? formatCustomerRow(customerRow)
      : input.customer_name || input.customer_nif || input.customer_email
        ? {
            id: 0,
            company_id: companyId,
            name: input.customer_name?.trim() || "Cliente contado",
            email: input.customer_email?.trim() || "",
            phone: "",
            nif: input.customer_nif?.trim() || "",
            notes: "",
            created_at: new Date().toISOString(),
          }
        : null;

    const nextStatus = input.status ?? "issued";
    const invoice = wrapHelperError(() =>
      buildManualInvoice({
        id: draft.id,
        company,
        customer,
        lines: input.lines!,
        invoice: { ...input, status: nextStatus },
        created_by: draft.created_by,
        number: draft.number,
        issued_at: nextStatus === "issued" ? new Date().toISOString() : draft.issued_at,
        profile,
      }),
    );

    const updateRes = await db
      .prepare(
        `UPDATE invoices
         SET project_id = ?, kind = ?, status = ?, issued_at = ?, operation_date = ?, due_at = ?,
             customer_id = ?, customer_name = ?, customer_nif = ?, customer_email = ?,
             lines = ?, base_cents = ?, vat_cents = ?, irpf_rate = ?, irpf_cents = ?,
             total_cents = ?, notes = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ? AND status = 'draft'`,
      )
      .bind(
        projectId,
        invoice.kind,
        invoice.status,
        invoice.issued_at,
        invoice.operation_date,
        invoice.due_at,
        invoice.customer_id,
        invoice.customer_name,
        invoice.customer_nif,
        invoice.customer_email,
        JSON.stringify(invoice.lines),
        invoice.base_cents,
        invoice.vat_cents,
        invoice.irpf_rate,
        invoice.irpf_cents,
        invoice.total_cents,
        invoice.notes,
        draft.id,
        companyId,
      )
      .run();
    if (Number(updateRes.meta.changes ?? 0) !== 1) {
      throw new HttpError("Solo se pueden modificar facturas en borrador", 409);
    }

    const updatedRow = await db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(draft.id, companyId)
      .first<Record<string, unknown>>();
    const saved = formatInvoice(updatedRow!);
    if (saved.status === "issued") {
      await appendVerifactuRecord(db, saved, profile, "alta");
    }
    return saved;
  }

  if (input?.rectifies_invoice_id) {
    const baseRow = await db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(Number(input.rectifies_invoice_id), companyId)
      .first<Record<string, unknown>>();
    if (!baseRow) {
      throw new HttpError("Factura original no encontrada", 404);
    }
    const base = formatInvoice(baseRow);
    if (base.status !== "issued") {
      throw new HttpError("Solo se pueden rectificar facturas emitidas", 409);
    }

    const issuedAt = new Date().toISOString();
    const series = (input.series ?? base.series).trim().toUpperCase() || base.series;
    const number = await nextInvoiceNumber(db, companyId, series, issuedAt.slice(0, 4));
    const invoice = wrapHelperError(() =>
      buildRectifyingInvoice({
        id: 0,
        base,
        number,
        created_by: userId,
        issued_at: issuedAt,
        notes: input.notes,
      }),
    );
    invoice.series = series;
    invoice.operation_date = input.operation_date || base.operation_date;

    const insertRes = await db
      .prepare(
        `INSERT INTO invoices (
           company_id, sale_id, rectifies_invoice_id, series, number, kind, status,
           issued_at, operation_date, due_at, seller_legal_name, seller_nif, seller_trade_name,
           customer_id, customer_name, customer_nif, customer_email, lines,
           base_cents, vat_cents, irpf_rate, irpf_cents, total_cents,
           paid_cents, payment_status, notes, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
      )
      .bind(
        companyId,
        invoice.sale_id,
        base.id,
        invoice.series,
        invoice.number,
        invoice.kind,
        invoice.status,
        invoice.issued_at,
        invoice.operation_date,
        invoice.due_at,
        invoice.seller_legal_name,
        invoice.seller_nif,
        invoice.seller_trade_name,
        invoice.customer_id,
        invoice.customer_name,
        invoice.customer_nif,
        invoice.customer_email,
        JSON.stringify(invoice.lines),
        invoice.base_cents,
        invoice.vat_cents,
        invoice.irpf_rate,
        invoice.irpf_cents,
        invoice.total_cents,
        invoice.notes,
        userId,
      )
      .run();

    const createdId = Number(insertRes.meta.last_row_id ?? 0);
    const [savedRow, profileRow] = await Promise.all([
      db
        .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
        .bind(createdId, companyId)
        .first<Record<string, unknown>>(),
      db
        .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
        .bind(companyId)
        .first<Record<string, unknown>>(),
    ]);
    const saved = formatInvoice(savedRow!);
    const profile = profileRow ? formatFiscalProfile(profileRow) : null;
    if (saved.status === "issued") {
      await appendVerifactuRecord(db, saved, profile, "alta");
    }
    return saved;
  }

  if (!input?.sale_id && input?.lines?.length) {
    const [companyRow, customerRow, profileRow] = await Promise.all([
      db.prepare("SELECT * FROM companies WHERE id = ?").bind(companyId).first<CompanyRow>(),
      input.customer_id
        ? db
            .prepare("SELECT * FROM customers WHERE id = ? AND company_id = ?")
            .bind(Number(input.customer_id), companyId)
            .first<Record<string, unknown>>()
        : Promise.resolve(null),
      db
        .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
        .bind(companyId)
        .first<Record<string, unknown>>(),
    ]);
    if (!companyRow) {
      throw new HttpError("Empresa no encontrada", 404);
    }
    const company = formatCompanyRow(companyRow);
    const profile = profileRow ? formatFiscalProfile(profileRow) : null;
    const customer: Customer | null = customerRow
      ? formatCustomerRow(customerRow)
      : input.customer_name || input.customer_nif || input.customer_email
        ? {
            id: 0,
            company_id: companyId,
            name: input.customer_name?.trim() || "Cliente contado",
            email: input.customer_email?.trim() || "",
            phone: "",
            nif: input.customer_nif?.trim() || "",
            notes: "",
            created_at: new Date().toISOString(),
          }
        : null;

    const issuedAt = new Date().toISOString();
    const series = (input.series ?? profile?.invoice_series ?? "F").trim().toUpperCase() || "F";
    const number = await nextInvoiceNumber(db, companyId, series, issuedAt.slice(0, 4));
    const invoice = wrapHelperError(() =>
      buildManualInvoice({
        id: 0,
        company,
        customer,
        lines: input.lines!,
        invoice: input,
        created_by: userId,
        number,
        issued_at: issuedAt,
        profile,
      }),
    );

    const insertRes = await db
      .prepare(
        `INSERT INTO invoices (
           company_id, project_id, sale_id, series, number, kind, status,
           issued_at, operation_date, due_at, seller_legal_name, seller_nif, seller_trade_name,
           customer_id, customer_name, customer_nif, customer_email, lines,
           base_cents, vat_cents, irpf_rate, irpf_cents, total_cents,
           paid_cents, payment_status, notes, created_by
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
      )
      .bind(
        companyId,
        projectId,
        invoice.series,
        invoice.number,
        invoice.kind,
        invoice.status,
        invoice.issued_at,
        invoice.operation_date,
        invoice.due_at,
        invoice.seller_legal_name,
        invoice.seller_nif,
        invoice.seller_trade_name,
        invoice.customer_id,
        invoice.customer_name,
        invoice.customer_nif,
        invoice.customer_email,
        JSON.stringify(invoice.lines),
        invoice.base_cents,
        invoice.vat_cents,
        invoice.irpf_rate,
        invoice.irpf_cents,
        invoice.total_cents,
        invoice.notes,
        userId,
      )
      .run();

    const createdId = Number(insertRes.meta.last_row_id ?? 0);
    const savedRow = await db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(createdId, companyId)
      .first<Record<string, unknown>>();
    const saved = formatInvoice(savedRow!);
    if (saved.status === "issued") {
      await appendVerifactuRecord(db, saved, profile, "alta");
    }
    return saved;
  }

  if (!input?.sale_id) {
    throw new HttpError("La venta o las líneas de la factura son obligatorias", 400);
  }
  const saleId = Number(input.sale_id);
  const saleRow = await db
    .prepare("SELECT * FROM sales WHERE id = ? AND company_id = ?")
    .bind(saleId, companyId)
    .first<Record<string, unknown>>();
  if (!saleRow) {
    throw new HttpError("Venta no encontrada", 404);
  }

  const existingInvoice = await db
    .prepare(
      "SELECT * FROM invoices WHERE sale_id = ? AND company_id = ? AND status <> 'cancelled' LIMIT 1",
    )
    .bind(saleId, companyId)
    .first<Record<string, unknown>>();
  if (existingInvoice) {
    return formatInvoice(existingInvoice);
  }

  const [companyRow, customerRow, linesResults, profileRow] = await Promise.all([
    db.prepare("SELECT * FROM companies WHERE id = ?").bind(companyId).first<CompanyRow>(),
    saleRow.customer_id
      ? db
          .prepare("SELECT id, company_id, name, email, phone, nif, notes, created_at FROM customers WHERE id = ? AND company_id = ?")
          .bind(Number(saleRow.customer_id), companyId)
          .first<Record<string, unknown>>()
      : Promise.resolve(null),
    queryPagedById((afterId, limit) =>
      db
        .prepare(
          `SELECT sl.id, sl.sale_id, sl.product_id, sl.qty, sl.returned_qty, sl.unit_price_cents,
                  sl.vat_rate, sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents,
                  p.name AS product_name
           FROM sale_lines sl
           JOIN products p ON p.id = sl.product_id
           WHERE sl.sale_id = ? AND sl.id > ?
           ORDER BY sl.id ASC
           LIMIT ?`,
        )
        .bind(saleId, afterId, limit),
    ),
    db
      .prepare(`SELECT ${FISCAL_PROFILE_COLUMNS} FROM fiscal_profiles WHERE company_id = ?`)
      .bind(companyId)
      .first<Record<string, unknown>>(),
  ]);
  if (!companyRow) {
    throw new HttpError("Empresa no encontrada", 404);
  }
  const company = formatCompanyRow(companyRow);
  const profile = profileRow ? formatFiscalProfile(profileRow) : null;
  const customer = customerRow ? formatCustomerRow(customerRow) : null;
  const sale: Sale = {
    id: Number(saleRow.id),
    company_id: companyId,
    customer_id: saleRow.customer_id == null ? null : Number(saleRow.customer_id),
    number: String(saleRow.number ?? ""),
    sold_at: toIso(saleRow.sold_at),
    subtotal_cents: Number(saleRow.subtotal_cents ?? 0),
    vat_cents: Number(saleRow.vat_cents ?? 0),
    total_cents: Number(saleRow.total_cents ?? 0),
    refunded_cents: Number(saleRow.refunded_cents ?? 0),
    notes: String(saleRow.notes ?? ""),
    status: String(saleRow.status ?? "completed"),
  };
  const saleLines: SaleLine[] = linesResults.map((line) => ({
    id: Number(line.id),
    sale_id: Number(line.sale_id),
    product_id: Number(line.product_id),
    product_name: line.product_name ? String(line.product_name) : undefined,
    qty: Number(line.qty),
    returned_qty: Number(line.returned_qty ?? 0),
    unit_price_cents: Number(line.unit_price_cents),
    vat_rate: (isVatRate(Number(line.vat_rate)) ? Number(line.vat_rate) : 21) as VatRate,
    line_base_cents: Number(line.line_base_cents),
    line_vat_cents: Number(line.line_vat_cents),
    line_total_cents: Number(line.line_total_cents),
  }));

  const issuedAt = new Date().toISOString();
  const series = (input.series ?? profile?.invoice_series ?? "F").trim().toUpperCase() || "F";
  const number = await nextInvoiceNumber(db, companyId, series, issuedAt.slice(0, 4));
  const invoice = wrapHelperError(() =>
    buildInvoiceFromSale({
      id: 0,
      company,
      customer,
      sale,
      lines: saleLines,
      invoice: input,
      created_by: userId,
      number,
      issued_at: issuedAt,
      profile,
    }),
  );

  const insertRes = await db
    .prepare(
      `INSERT INTO invoices (
         company_id, project_id, sale_id, series, number, kind, status,
         issued_at, operation_date, due_at, seller_legal_name, seller_nif, seller_trade_name,
         customer_id, customer_name, customer_nif, customer_email, lines,
         base_cents, vat_cents, irpf_rate, irpf_cents, total_cents,
         paid_cents, payment_status, notes, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
    )
    .bind(
      companyId,
      projectId,
      invoice.sale_id,
      invoice.series,
      invoice.number,
      invoice.kind,
      invoice.status,
      invoice.issued_at,
      invoice.operation_date,
      invoice.due_at,
      invoice.seller_legal_name,
      invoice.seller_nif,
      invoice.seller_trade_name,
      invoice.customer_id,
      invoice.customer_name,
      invoice.customer_nif,
      invoice.customer_email,
      JSON.stringify(invoice.lines),
      invoice.base_cents,
      invoice.vat_cents,
      invoice.irpf_rate,
      invoice.irpf_cents,
      invoice.total_cents,
      invoice.notes,
      userId,
    )
    .run();

  const createdId = Number(insertRes.meta.last_row_id ?? 0);
  const savedRow = await db
    .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
    .bind(createdId, companyId)
    .first<Record<string, unknown>>();
  const saved = formatInvoice(savedRow!);
  if (saved.status === "issued") {
    await appendVerifactuRecord(db, saved, profile, "alta");
  }
  return saved;
}

async function cancelInvoice(db: D1Database, companyId: number, id: number): Promise<Invoice> {
  if (!Number.isInteger(id) || id <= 0) {
    throw new HttpError("Factura no encontrada", 404);
  }
  const existing = await db
    .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!existing) {
    throw new HttpError("Factura no encontrada", 404);
  }
  const previousStatus = String(existing.status);
  if (previousStatus === "cancelled") {
    return formatInvoice(existing);
  }

  const batchRes = await db.batch([
    db
      .prepare(
        "UPDATE invoices SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ? AND status <> 'cancelled'",
      )
      .bind(id, companyId),
    db
      .prepare(
        `UPDATE budgets
         SET status = 'sent', invoice_id = NULL, converted_at = NULL, accepted_at = NULL, updated_at = CURRENT_TIMESTAMP
         WHERE invoice_id = ? AND company_id = ?`,
      )
      .bind(id, companyId),
  ]);

  const didTransition = Number(batchRes[0]?.meta?.changes ?? 0) === 1;

  const [updatedRow, profileRow] = await Promise.all([
    db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(id, companyId)
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
      .bind(companyId)
      .first<Record<string, unknown>>(),
  ]);
  const saved = formatInvoice(updatedRow!);
  const profile = profileRow ? formatFiscalProfile(profileRow) : null;
  if (didTransition && previousStatus === "issued") {
    await appendVerifactuRecord(db, saved, profile, "anulacion");
  }
  return saved;
}

async function listInvoicePaymentsPage(
  db: D1Database,
  companyId: number,
  invoiceId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<InvoicePayment>> {
  const decoded = decodeCursor(cursor, { paid_at: "string", id: "positive_int" });
  const clauses = ["invoice_id = ?", "company_id = ?"];
  const params: unknown[] = [invoiceId, companyId];
  if (decoded) {
    clauses.push("(paid_at < ? OR (paid_at = ? AND id < ?))");
    params.push(decoded.paid_at, decoded.paid_at, decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT id, invoice_id, company_id, amount_cents, paid_at, method, notes, created_by
       FROM invoice_payments
       WHERE ${clauses.join(" AND ")}
       ORDER BY paid_at DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ paid_at: String(last.paid_at ?? ""), id: Number(last.id) })
      : null;
  return {
    items: slice.map(formatInvoicePayment),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function addInvoicePayment(
  db: D1Database,
  companyId: number,
  userId: number,
  input: InvoicePaymentInput,
): Promise<InvoicePayment> {
  const invoiceId = Number(input?.invoice_id);
  const amount = Math.round(Number(input?.amount_cents));
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new HttpError("El importe debe ser mayor que cero", 400);
  }
  const paidAt = input?.paid_at ? String(input.paid_at) : new Date().toISOString();
  const method = normalizePaymentMethod(input?.method);
  const notes = String(input?.notes ?? "");
  const idempotencyKey = normalizePaymentIdempotencyKey(input?.idempotency_key);
  const payloadHash = idempotencyKey
    ? await sha256Hex(
        JSON.stringify({
          invoice_id: invoiceId,
          amount_cents: amount,
          method,
          notes,
          paid_at: input?.paid_at ?? null,
        }),
      )
    : null;

  if (idempotencyKey && payloadHash) {
    const prior = await findIdempotentPayment(
      db,
      companyId,
      "invoice.payment",
      idempotencyKey,
      payloadHash,
      formatInvoicePayment,
    );
    if (prior) return prior;
  }

  const invoiceRow = await db
    .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
    .bind(invoiceId, companyId)
    .first<Record<string, unknown>>();
  if (!invoiceRow) {
    throw new HttpError("Factura no encontrada", 404);
  }
  const invoice = formatInvoice(invoiceRow);
  if (invoice.status !== "issued") {
    throw new HttpError("Solo se pueden cobrar facturas emitidas", 409);
  }
  if (amount > invoice.total_cents - invoice.paid_cents) {
    throw new HttpError("El cobro supera el importe pendiente", 409);
  }

  const paidCents = invoice.paid_cents + amount;
  const paymentStatus = paidCents >= invoice.total_cents ? "paid" : "partial";

  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE invoices
         SET paid_cents = ?, payment_status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ? AND status = 'issued' AND paid_cents = ? AND paid_cents + ? <= total_cents`,
      )
      .bind(paidCents, paymentStatus, invoice.id, companyId, invoice.paid_cents, amount),
    db
      .prepare(
        `INSERT INTO invoice_payments (invoice_id, company_id, amount_cents, paid_at, method, notes, created_by)
         SELECT ?, ?, ?, ?, ?, ?, ?
         WHERE changes() = 1`,
      )
      .bind(invoice.id, companyId, amount, paidAt, method, notes, userId),
  ];

  if (idempotencyKey && payloadHash) {
    statements.push(
      db
        .prepare(
          `INSERT INTO idempotency_keys (company_id, operation, key, payload_hash, response_json)
           SELECT company_id, 'invoice.payment', ?, ?,
             json_object(
               'id', id,
               'invoice_id', invoice_id,
               'company_id', company_id,
               'amount_cents', amount_cents,
               'paid_at', paid_at,
               'method', method,
               'notes', notes,
               'created_by', created_by
             )
           FROM invoice_payments
           WHERE id = last_insert_rowid() AND company_id = ? AND changes() = 1`,
        )
        .bind(idempotencyKey, payloadHash, companyId),
    );
  }

  statements.push(
    db
      .prepare(
        `INSERT INTO cash_movements (company_id, project_id, kind, amount_cents, category, description, sale_id, occurred_at)
         SELECT ?, ?, 'income', ?, 'cobro_factura', ?, ?, ?
         WHERE changes() = 1`,
      )
      .bind(
        companyId,
        invoice.project_id ?? null,
        amount,
        `Cobro ${invoice.series}-${invoice.number}`,
        invoice.sale_id,
        paidAt,
      ),
  );

  let batchRes;
  try {
    batchRes = await db.batch(statements);
  } catch (err) {
    if (idempotencyKey && payloadHash && isUniqueConstraintError(err)) {
      const prior = await findIdempotentPayment(
        db,
        companyId,
        "invoice.payment",
        idempotencyKey,
        payloadHash,
        formatInvoicePayment,
      );
      if (prior) return prior;
    }
    throw err;
  }

  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    if (idempotencyKey && payloadHash) {
      const prior = await findIdempotentPayment(
        db,
        companyId,
        "invoice.payment",
        idempotencyKey,
        payloadHash,
        formatInvoicePayment,
      );
      if (prior) return prior;
    }
    throw new HttpError("El estado o saldo cobrado de la factura cambió concurrentemente", 409);
  }

  const paymentId = Number(batchRes[1]?.meta?.last_row_id ?? 0);
  const paymentRow = await db
    .prepare("SELECT * FROM invoice_payments WHERE id = ? AND company_id = ?")
    .bind(paymentId, companyId)
    .first<Record<string, unknown>>();
  if (!paymentRow) {
    throw new HttpError("No se pudo recuperar el cobro registrado", 500);
  }
  return formatInvoicePayment(paymentRow);
}

async function listBudgetsPage(
  db: D1Database,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<Budget>> {
  const decoded = decodeCursor(cursor, { operation_date: "string", id: "positive_int" });
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded) {
    clauses.push("(operation_date < ? OR (operation_date = ? AND id < ?))");
    params.push(decoded.operation_date, decoded.operation_date, decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT ${BUDGET_COLUMNS}
       FROM budgets
       WHERE ${clauses.join(" AND ")}
       ORDER BY operation_date DESC, id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ operation_date: String(last.operation_date ?? ""), id: Number(last.id) })
      : null;
  return {
    items: slice.map(formatBudget),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function getBudget(db: D1Database, companyId: number, id: number): Promise<Budget> {
  const row = await db
    .prepare("SELECT * FROM budgets WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!row) {
    throw new HttpError("Presupuesto no encontrado", 404);
  }
  return formatBudget(row);
}

async function upsertBudget(
  db: D1Database,
  companyId: number,
  userId: number,
  input: BudgetInput,
): Promise<Budget> {
  const projectExplanation = String(input?.project_explanation ?? "").trim();
  if (!projectExplanation) {
    throw new HttpError("Explica el proyecto y su alcance antes de guardar el presupuesto", 400);
  }

  const normalizedLines = normalizeBudgetLines(input?.lines ?? []);
  const globalDiscountType = input?.global_discount_type === "amount" ? "amount" : "percent";
  const globalDiscountValue = Math.max(0, Number(input?.global_discount_value ?? 0));
  if (!Number.isFinite(globalDiscountValue)) {
    throw new HttpError("El descuento general no es válido", 400);
  }

  const afterLineDiscounts = normalizedLines.reduce((sum, line) => sum + line.base_cents, 0);
  const requestedGlobalDiscount =
    globalDiscountType === "percent"
      ? Math.round((afterLineDiscounts * Math.min(100, globalDiscountValue)) / 100)
      : Math.round(globalDiscountValue * 100);
  const globalDiscountCents = Math.min(afterLineDiscounts, requestedGlobalDiscount);

  let allocatedGlobalDiscount = 0;
  const lines = normalizedLines.map((line, index) => {
    const share =
      index === normalizedLines.length - 1
        ? globalDiscountCents - allocatedGlobalDiscount
        : afterLineDiscounts
          ? Math.round((globalDiscountCents * line.base_cents) / afterLineDiscounts)
          : 0;
    allocatedGlobalDiscount += share;
    const base_cents = Math.max(0, line.base_cents - share);
    const vat_cents = Math.round((base_cents * line.vat_rate) / 100);
    return {
      ...line,
      global_discount_cents: share,
      base_cents,
      vat_cents,
      total_cents: base_cents + vat_cents,
    };
  });

  const baseCents = lines.reduce((sum, line) => sum + line.base_cents, 0);
  const vatCents = lines.reduce((sum, line) => sum + line.vat_cents, 0);
  const discountCents = lines.reduce(
    (sum, line) => sum + line.discount_cents + line.global_discount_cents,
    0,
  );
  const irpfRate = Math.max(0, Math.min(100, Number(input?.irpf_rate ?? 0)));
  if (!Number.isFinite(irpfRate)) {
    throw new HttpError("La retención no es válida", 400);
  }
  const irpfCents = Math.round((baseCents * irpfRate) / 100);
  const totalCents = baseCents + vatCents - irpfCents;

  const status = (input?.status ?? "draft") as BudgetStatus;
  if (status !== "draft" && status !== "sent") {
    throw new HttpError("Un presupuesto solo se guarda como borrador o enviado", 400);
  }

  const operationDate =
    String(input?.operation_date ?? "").slice(0, 10) || new Date().toISOString().slice(0, 10);
  const series = String(input?.series ?? "E").trim().toUpperCase() || "E";
  const dueAt = input?.due_at ? String(input.due_at).slice(0, 10) : null;
  const customerId = input?.customer_id == null ? null : Number(input.customer_id);
  const customerRow =
    customerId == null
      ? null
      : await db
          .prepare("SELECT id, name, nif, email FROM customers WHERE id = ? AND company_id = ?")
          .bind(customerId, companyId)
          .first<{ id: number; name: string; nif: string; email: string }>();
  if (customerId != null && !customerRow) {
    throw new HttpError("El cliente seleccionado no pertenece a la empresa activa", 400);
  }

  const customerName = customerRow?.name ?? String(input?.customer_name ?? "").trim();
  const customerNif = customerRow?.nif ?? String(input?.customer_nif ?? "").trim();
  const customerEmail = customerRow?.email ?? String(input?.customer_email ?? "").trim();
  const tags = Array.isArray(input?.tags)
    ? input.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 50)
    : [];
  const paymentMethod = String(input?.payment_method ?? "").trim();
  const account = String(input?.account ?? "").trim();
  const notes = String(input?.notes ?? "").trim();

  if (input?.id != null) {
    const budgetId = Number(input.id);
    const currentRow = await db
      .prepare("SELECT * FROM budgets WHERE id = ? AND company_id = ?")
      .bind(budgetId, companyId)
      .first<Record<string, unknown>>();
    if (!currentRow) {
      throw new HttpError("Presupuesto no encontrado", 404);
    }
    const current = formatBudget(currentRow);
    if (current.status !== "draft" && current.status !== "sent") {
      throw new HttpError("Solo se pueden editar presupuestos en borrador o enviados", 409);
    }

    const updateRes = await db
      .prepare(
        `UPDATE budgets
         SET series = ?, status = ?, operation_date = ?, due_at = ?,
             customer_id = ?, customer_name = ?, customer_nif = ?, customer_email = ?,
             project_explanation = ?, lines = ?, global_discount_type = ?, global_discount_value = ?,
             discount_cents = ?, base_cents = ?, vat_cents = ?, irpf_rate = ?, irpf_cents = ?,
             total_cents = ?, payment_method = ?, account = ?, tags = ?, notes = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ? AND company_id = ? AND status IN ('draft', 'sent')`,
      )
      .bind(
        series,
        status,
        operationDate,
        dueAt,
        customerId,
        customerName,
        customerNif,
        customerEmail,
        projectExplanation,
        JSON.stringify(lines),
        globalDiscountType,
        globalDiscountValue,
        discountCents,
        baseCents,
        vatCents,
        irpfRate,
        irpfCents,
        totalCents,
        paymentMethod,
        account,
        JSON.stringify(tags),
        notes,
        current.id,
        companyId,
      )
      .run();
    if (Number(updateRes.meta.changes ?? 0) !== 1) {
      throw new HttpError("Solo se pueden editar presupuestos en borrador o enviados", 409);
    }

    return getBudget(db, companyId, current.id);
  }

  let number = String(input?.number ?? "").trim().toUpperCase();
  if (!number) {
    number = await nextBudgetNumber(db, companyId, series, operationDate.slice(0, 4));
  }

  let insertRes;
  try {
    insertRes = await db
      .prepare(
        `INSERT INTO budgets (
           company_id, series, number, status, operation_date, due_at,
           customer_id, customer_name, customer_nif, customer_email,
           project_explanation, lines, global_discount_type, global_discount_value,
           discount_cents, base_cents, vat_cents, irpf_rate, irpf_cents, total_cents,
           payment_method, account, tags, notes, created_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        companyId,
        series,
        number,
        status,
        operationDate,
        dueAt,
        customerId,
        customerName,
        customerNif,
        customerEmail,
        projectExplanation,
        JSON.stringify(lines),
        globalDiscountType,
        globalDiscountValue,
        discountCents,
        baseCents,
        vatCents,
        irpfRate,
        irpfCents,
        totalCents,
        paymentMethod,
        account,
        JSON.stringify(tags),
        notes,
        userId,
      )
      .run();
  } catch (err) {
    if (err instanceof Error && /UNIQUE/i.test(err.message)) {
      throw new HttpError("Ya existe un presupuesto con ese número en la serie", 409);
    }
    throw err;
  }

  return getBudget(db, companyId, Number(insertRes.meta.last_row_id ?? 0));
}

async function updateBudgetStatus(
  db: D1Database,
  companyId: number,
  id: number,
  nextStatus: BudgetStatus,
): Promise<Budget> {
  if (!ALLOWED_BUDGET_STATUSES.has(nextStatus) || nextStatus === "invoiced") {
    throw new HttpError("Estado de presupuesto no válido", 400);
  }
  const currentRow = await db
    .prepare("SELECT * FROM budgets WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!currentRow) {
    throw new HttpError("Presupuesto no encontrado", 404);
  }
  const current = formatBudget(currentRow);
  if (!BUDGET_TRANSITIONS[current.status]?.includes(nextStatus)) {
    throw new HttpError(`No se puede pasar de ${current.status} a ${nextStatus}`, 409);
  }

  const updateRes =
    nextStatus === "accepted"
      ? await db
          .prepare(
            `UPDATE budgets
             SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP, rejected_at = NULL, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND company_id = ? AND status = ?`,
          )
          .bind(current.id, companyId, current.status)
          .run()
      : nextStatus === "rejected"
        ? await db
            .prepare(
              `UPDATE budgets
               SET status = 'rejected', rejected_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND company_id = ? AND status = ?`,
            )
            .bind(current.id, companyId, current.status)
            .run()
        : await db
            .prepare(
              `UPDATE budgets
               SET status = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND company_id = ? AND status = ?`,
            )
            .bind(nextStatus, current.id, companyId, current.status)
            .run();

  if (Number(updateRes.meta.changes ?? 0) !== 1) {
    throw new HttpError("El estado del presupuesto cambió concurrentemente", 409);
  }
  return getBudget(db, companyId, current.id);
}

async function convertBudgetToInvoice(
  db: D1Database,
  companyId: number,
  userId: number,
  id: number,
): Promise<{ budget: Budget; invoice: Invoice }> {
  const budgetRow = await db
    .prepare("SELECT * FROM budgets WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!budgetRow) {
    throw new HttpError("Presupuesto no encontrado", 404);
  }
  const budget = formatBudget(budgetRow);
  if (budget.status !== "accepted") {
    throw new HttpError("Solo se puede convertir un presupuesto aceptado", 409);
  }
  if (budget.invoice_id) {
    throw new HttpError("Este presupuesto ya tiene una factura", 409);
  }

  const [companyRow, customerRow, profileRow] = await Promise.all([
    db.prepare("SELECT * FROM companies WHERE id = ?").bind(companyId).first<CompanyRow>(),
    budget.customer_id
      ? db
          .prepare("SELECT * FROM customers WHERE id = ? AND company_id = ?")
          .bind(budget.customer_id, companyId)
          .first<Record<string, unknown>>()
      : Promise.resolve(null),
    db
      .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
      .bind(companyId)
      .first<Record<string, unknown>>(),
  ]);
  if (!companyRow) {
    throw new HttpError("Empresa no encontrada", 404);
  }
  const company = formatCompanyRow(companyRow);
  const customer = customerRow ? formatCustomerRow(customerRow) : null;
  const profile = profileRow ? formatFiscalProfile(profileRow) : null;

  const issuedAt = new Date().toISOString();
  const invoiceSeries = (profile?.invoice_series ?? "F").trim().toUpperCase() || "F";
  const invoiceNumber = await nextInvoiceNumber(db, companyId, invoiceSeries, issuedAt.slice(0, 4));

  const invoice = wrapHelperError(() =>
    buildManualInvoice({
      id: 0,
      company,
      customer,
      lines: budget.lines.map((line) => ({
        description: line.description,
        quantity: line.quantity,
        unit_price_cents: Math.round(line.base_cents / line.quantity),
        vat_rate: line.vat_rate,
      })),
      invoice: {
        status: "issued",
        series: invoiceSeries,
        kind: customer?.nif ? "complete" : "simplified",
        operation_date: budget.operation_date,
        due_at: budget.due_at,
        irpf_rate: budget.irpf_rate,
        notes: budget.notes,
      },
      created_by: userId,
      number: invoiceNumber,
      issued_at: issuedAt,
      profile,
    }),
  );

  const insertRes = await db
    .prepare(
      `INSERT INTO invoices (
         company_id, sale_id, series, number, kind, status,
         issued_at, operation_date, due_at, seller_legal_name, seller_nif, seller_trade_name,
         customer_id, customer_name, customer_nif, customer_email, lines,
         base_cents, vat_cents, irpf_rate, irpf_cents, total_cents,
         paid_cents, payment_status, notes, created_by
       ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)`,
    )
    .bind(
      companyId,
      invoice.series,
      invoice.number,
      invoice.kind,
      invoice.status,
      invoice.issued_at,
      invoice.operation_date,
      invoice.due_at,
      invoice.seller_legal_name,
      invoice.seller_nif,
      invoice.seller_trade_name,
      invoice.customer_id,
      invoice.customer_name,
      invoice.customer_nif,
      invoice.customer_email,
      JSON.stringify(invoice.lines),
      invoice.base_cents,
      invoice.vat_cents,
      invoice.irpf_rate,
      invoice.irpf_cents,
      invoice.total_cents,
      invoice.notes,
      userId,
    )
    .run();

  const invoiceId = Number(insertRes.meta.last_row_id ?? 0);

  const budgetUpdate = await db
    .prepare(
      `UPDATE budgets
       SET status = 'invoiced', invoice_id = ?, converted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ? AND status = 'accepted' AND invoice_id IS NULL`,
    )
    .bind(invoiceId, budget.id, companyId)
    .run();

  if (Number(budgetUpdate.meta.changes ?? 0) !== 1) {
    await db
      .prepare("DELETE FROM invoices WHERE id = ? AND company_id = ?")
      .bind(invoiceId, companyId)
      .run();
    throw new HttpError("El presupuesto ya fue convertido o modificado concurrentemente", 409);
  }

  const [updatedBudget, invoiceRow] = await Promise.all([
    getBudget(db, companyId, budget.id),
    db
      .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
      .bind(invoiceId, companyId)
      .first<Record<string, unknown>>(),
  ]);
  const createdInvoice = formatInvoice(invoiceRow!);
  await appendVerifactuRecord(db, createdInvoice, profile, "alta");
  return { budget: updatedBudget, invoice: createdInvoice };
}

async function reopenInvoicedBudget(
  db: D1Database,
  companyId: number,
  id: number,
): Promise<Budget> {
  const budgetRow = await db
    .prepare("SELECT * FROM budgets WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  if (!budgetRow) {
    throw new HttpError("Presupuesto no encontrado", 404);
  }
  const budget = formatBudget(budgetRow);
  if (budget.status !== "invoiced" || !budget.invoice_id) {
    throw new HttpError("Este presupuesto no tiene una factura vinculada", 409);
  }

  const invoiceRow = await db
    .prepare("SELECT * FROM invoices WHERE id = ? AND company_id = ?")
    .bind(budget.invoice_id, companyId)
    .first<Record<string, unknown>>();
  if (!invoiceRow) {
    throw new HttpError("Factura vinculada no encontrada", 404);
  }
  const invoice = formatInvoice(invoiceRow);

  const [paymentCountRow, rectifyingCountRow, profileRow] = await Promise.all([
    db
      .prepare("SELECT COUNT(*) AS count FROM invoice_payments WHERE invoice_id = ? AND company_id = ?")
      .bind(invoice.id, companyId)
      .first<{ count: number }>(),
    db
      .prepare("SELECT COUNT(*) AS count FROM invoices WHERE rectifies_invoice_id = ? AND company_id = ?")
      .bind(invoice.id, companyId)
      .first<{ count: number }>(),
    db
      .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
      .bind(companyId)
      .first<Record<string, unknown>>(),
  ]);

  if (invoice.paid_cents > 0 || Number(paymentCountRow?.count ?? 0) > 0) {
    throw new HttpError("No se puede deshacer: la factura ya tiene cobros registrados", 409);
  }
  if (Number(rectifyingCountRow?.count ?? 0) > 0) {
    throw new HttpError("No se puede deshacer: la factura ya tiene un abono vinculado", 409);
  }

  const reopenRes = await db
    .prepare(
      `UPDATE budgets
       SET status = 'sent', invoice_id = NULL, converted_at = NULL, accepted_at = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ? AND status = 'invoiced' AND invoice_id = ?`,
    )
    .bind(budget.id, companyId, invoice.id)
    .run();
  if (Number(reopenRes.meta.changes ?? 0) !== 1) {
    throw new HttpError("El estado del presupuesto cambió concurrentemente", 409);
  }

  if (invoice.status !== "cancelled") {
    await db
      .prepare(
        "UPDATE invoices SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?",
      )
      .bind(invoice.id, companyId)
      .run();
  }

  const profile = profileRow ? formatFiscalProfile(profileRow) : null;
  if (invoice.status === "issued") {
    await appendVerifactuRecord(db, { ...invoice, status: "cancelled" }, profile, "anulacion");
  }

  return getBudget(db, companyId, budget.id);
}

async function deleteBudget(
  db: D1Database,
  companyId: number,
  id: number,
): Promise<{ ok: true }> {
  const row = await db
    .prepare("SELECT status FROM budgets WHERE id = ? AND company_id = ?")
    .bind(id, companyId)
    .first<{ status: string }>();
  if (!row) {
    throw new HttpError("Presupuesto no encontrado", 404);
  }
  if (row.status !== "draft") {
    throw new HttpError("Solo se pueden eliminar presupuestos en borrador", 409);
  }
  const delRes = await db
    .prepare("DELETE FROM budgets WHERE id = ? AND company_id = ? AND status = 'draft'")
    .bind(id, companyId)
    .run();
  if (Number(delRes.meta.changes ?? 0) !== 1) {
    throw new HttpError("Solo se pueden eliminar presupuestos en borrador", 409);
  }
  return { ok: true };
}

async function listVerifactuRecordsPage(
  db: D1Database,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<VerifactuRecord>> {
  const decoded = decodeCursor(cursor, { id: "positive_int" });
  const clauses = ["company_id = ?"];
  const params: unknown[] = [companyId];
  if (decoded) {
    clauses.push("id < ?");
    params.push(decoded.id);
  }
  params.push(limit + 1);
  const rows = await db
    .prepare(
      `SELECT ${VERIFACTU_COLUMNS}
       FROM verifactu_records
       WHERE ${clauses.join(" AND ")}
       ORDER BY id DESC
       LIMIT ?`,
    )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ id: Number(last.id) }) : null;
  return {
    items: slice.map(formatVerifactuRecord),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function listVerifactuRecords(
  db: D1Database,
  companyId: number,
): Promise<VerifactuRecord[]> {
  return collectAllKeysetPages((cursor, limit) =>
    listVerifactuRecordsPage(db, companyId, cursor, limit),
  );
}

async function vatSummary(
  db: D1Database,
  companyId: number,
  from: string,
  to: string,
): Promise<VatSummary> {
  const fromStr = String(from ?? "").trim();
  const toStr = String(to ?? "").trim();
  const fromMs = Date.parse(fromStr);
  const toMs = Date.parse(toStr.includes("T") ? toStr : `${toStr}T23:59:59.999Z`);
  if (!fromStr || !toStr || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    throw new HttpError("Rango de fechas no válido", 400);
  }

  const bucketsMap = new Map<VatRate, { base: number; vat: number; total: number }>(
    VAT_RATES.map((rate) => [rate, { base: 0, vat: 0, total: 0 }]),
  );

  let totalBase = 0;
  let totalVat = 0;
  let totalSales = 0;
  let afterId = 0;

  while (true) {
    const page = await db
      .prepare(
        `SELECT sl.id, sl.product_id, sl.qty, sl.returned_qty, sl.vat_rate,
                sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents,
                s.sold_at
         FROM sale_lines sl
         JOIN sales s ON sl.sale_id = s.id
         WHERE s.status IN ('completed', 'partially_returned')
           AND s.company_id = ?
           AND sl.id > ?
         ORDER BY sl.id ASC
         LIMIT ?`,
      )
      .bind(companyId, afterId, MAX_PAGE_LIMIT)
      .all<Record<string, unknown>>();

    for (const l of page.results) {
      const soldMs = Date.parse(toIso(l.sold_at));
      if (!Number.isFinite(soldMs) || soldMs < fromMs || soldMs > toMs) {
        continue;
      }
      const net = remainingLineAmounts({
        id: Number(l.id),
        product_id: Number(l.product_id),
        qty: Number(l.qty),
        returned_qty: Number(l.returned_qty ?? 0),
        line_total_cents: Number(l.line_total_cents),
        line_base_cents: Number(l.line_base_cents),
        line_vat_cents: Number(l.line_vat_cents),
      });
      const rawRate = Number(l.vat_rate);
      const rate: VatRate = isVatRate(rawRate) ? rawRate : 21;
      const bucket = bucketsMap.get(rate)!;
      bucket.base += net.base_cents;
      bucket.vat += net.vat_cents;
      bucket.total += net.total_cents;
      totalBase += net.base_cents;
      totalVat += net.vat_cents;
      totalSales += net.total_cents;
    }

    if (page.results.length < MAX_PAGE_LIMIT) break;
    const nextId = Number(page.results[page.results.length - 1]?.id ?? 0);
    if (!Number.isFinite(nextId) || nextId <= afterId) break;
    afterId = nextId;
  }

  const buckets: VatBucket[] = VAT_RATES.map((vat_rate) => {
    const b = bucketsMap.get(vat_rate)!;
    return {
      vat_rate,
      base_cents: b.base,
      vat_cents: b.vat,
      total_cents: b.total,
    };
  });

  return {
    from: fromStr,
    to: toStr,
    buckets,
    base_cents: totalBase,
    vat_cents: totalVat,
    total_cents: totalSales,
  };
}

async function listFiscalProfiles(db: D1Database, companyId: number): Promise<FiscalProfile[]> {
  await db
    .prepare("INSERT OR IGNORE INTO fiscal_profiles (company_id) VALUES (?)")
    .bind(companyId)
    .run();
  const rows = await db
    .prepare(`SELECT ${FISCAL_PROFILE_COLUMNS} FROM fiscal_profiles WHERE company_id = ? LIMIT 1`)
    .bind(companyId)
    .all<Record<string, unknown>>();
  return rows.results.map(formatFiscalProfile);
}

async function upsertFiscalProfile(
  db: D1Database,
  companyId: number,
  input: Record<string, unknown>,
): Promise<FiscalProfile> {
  const prevRow = await db
    .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
    .bind(companyId)
    .first<Record<string, unknown>>();
  const previous = prevRow ? formatFiscalProfile(prevRow) : null;

  const regime = String(input?.regime ?? previous?.regime ?? "general");
  const period = String(input?.period ?? previous?.period ?? "quarterly");
  const entityType = String(input?.entity_type ?? previous?.entity_type ?? "autonomo");
  if (!["general", "simplified", "recargo_equivalencia", "other"].includes(regime)) {
    throw new HttpError("Régimen fiscal no válido", 400);
  }
  if (!["monthly", "quarterly"].includes(period)) {
    throw new HttpError("Periodicidad no válida", 400);
  }
  if (!["autonomo", "sociedad", "otra"].includes(entityType)) {
    throw new HttpError("Tipo de contribuyente no válido", 400);
  }

  const taxSetup = normalizeTaxSetup(
    (input?.tax_setup as Partial<FiscalTaxSetup> | undefined) ?? previous?.tax_setup,
  );
  if (
    entityType === "autonomo" &&
    !["direct_estimation", "objective_estimation", "none"].includes(taxSetup.income_regime)
  ) {
    throw new HttpError("Selecciona el régimen de IRPF del autónomo", 400);
  }

  const siiEnabled =
    input?.sii_enabled === undefined ? !!previous?.sii_enabled : Boolean(input.sii_enabled);
  if (siiEnabled && period !== "monthly") {
    throw new HttpError("El SII requiere periodicidad mensual", 400);
  }

  const rate = Number(input?.default_irpf_rate ?? previous?.default_irpf_rate ?? 0);
  if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
    throw new HttpError("El IRPF debe estar entre 0 y 100", 400);
  }

  const verifactuMode = String(input?.verifactu_mode ?? previous?.verifactu_mode ?? "disabled");
  if (!["disabled", "test", "production"].includes(verifactuMode)) {
    throw new HttpError("Modo VERI*FACTU no válido", 400);
  }

  const producerNif = String(
    input?.verifactu_producer_nif ?? previous?.verifactu_producer_nif ?? "",
  )
    .trim()
    .toUpperCase();
  if (verifactuMode !== "disabled" && !producerNif) {
    throw new HttpError("El NIF emisor es obligatorio para activar VERI*FACTU", 400);
  }

  const profileCompleted =
    input?.profile_completed === undefined
      ? !!previous?.profile_completed
      : input.profile_completed === true;

  const taxModels = deriveTaxModels({
    entity_type: entityType as FiscalEntityType,
    regime: regime as FiscalRegime,
    period: period as FiscalPeriod,
    sii_enabled: siiEnabled,
    profile_completed: profileCompleted,
    tax_setup: taxSetup,
  });

  const invoiceSeries =
    String(input?.invoice_series ?? previous?.invoice_series ?? "F")
      .trim()
      .toUpperCase() || "F";
  const irpfEnabled =
    input?.irpf_enabled === undefined ? !!previous?.irpf_enabled : Boolean(input.irpf_enabled);

  await db
    .prepare(
      `INSERT INTO fiscal_profiles (
         company_id, invoice_series, regime, period, entity_type, irpf_enabled, default_irpf_rate,
         sii_enabled, verifactu_mode, verifactu_software_id, verifactu_software_name,
         verifactu_software_version, verifactu_producer_name, verifactu_producer_nif,
         tax_models, tax_setup, profile_completed, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(company_id) DO UPDATE SET
         invoice_series = excluded.invoice_series,
         regime = excluded.regime,
         period = excluded.period,
         entity_type = excluded.entity_type,
         irpf_enabled = excluded.irpf_enabled,
         default_irpf_rate = excluded.default_irpf_rate,
         sii_enabled = excluded.sii_enabled,
         verifactu_mode = excluded.verifactu_mode,
         verifactu_software_id = excluded.verifactu_software_id,
         verifactu_software_name = excluded.verifactu_software_name,
         verifactu_software_version = excluded.verifactu_software_version,
         verifactu_producer_name = excluded.verifactu_producer_name,
         verifactu_producer_nif = excluded.verifactu_producer_nif,
         tax_models = excluded.tax_models,
         tax_setup = excluded.tax_setup,
         profile_completed = excluded.profile_completed,
         updated_at = CURRENT_TIMESTAMP`,
    )
    .bind(
      companyId,
      invoiceSeries,
      regime,
      period,
      entityType,
      irpfEnabled ? 1 : 0,
      rate,
      siiEnabled ? 1 : 0,
      verifactuMode,
      String(input?.verifactu_software_id ?? previous?.verifactu_software_id ?? "hexa-crm"),
      String(input?.verifactu_software_name ?? previous?.verifactu_software_name ?? "Hexa CRM"),
      String(input?.verifactu_software_version ?? previous?.verifactu_software_version ?? "0.3.2"),
      String(input?.verifactu_producer_name ?? previous?.verifactu_producer_name ?? ""),
      producerNif,
      JSON.stringify(taxModels.map((model) => model.code)),
      JSON.stringify(taxSetup),
      profileCompleted ? 1 : 0,
    )
    .run();

  const updated = await db
    .prepare("SELECT * FROM fiscal_profiles WHERE company_id = ?")
    .bind(companyId)
    .first<Record<string, unknown>>();
  if (!updated) {
    throw new HttpError("No se pudo guardar el perfil fiscal", 500);
  }
  return formatFiscalProfile(updated);
}

async function model303Draft(
  db: D1Database,
  companyId: number,
  from: string,
  to: string,
): Promise<Model303Draft> {
  const fromStr = String(from ?? "").trim();
  const toStr = String(to ?? "").trim();
  if (!fromStr || !toStr || !Number.isFinite(Date.parse(fromStr)) || !Number.isFinite(Date.parse(toStr))) {
    throw new HttpError("Rango de fechas no válido", 400);
  }

  const [salesRows, linesRows, expenseRows, profileRow] = await Promise.all([
    queryPagedById((afterId, limit) =>
      db
        .prepare(
          `SELECT id, company_id, customer_id, number, sold_at, subtotal_cents,
                  vat_cents, total_cents, refunded_cents, notes, status
           FROM sales
           WHERE company_id = ? AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      db
        .prepare(
          `SELECT sl.id, sl.sale_id, sl.product_id, sl.qty, sl.returned_qty, sl.vat_rate,
                  sl.line_base_cents, sl.line_vat_cents, sl.line_total_cents
           FROM sale_lines sl
           JOIN sales s ON s.id = sl.sale_id
           WHERE s.company_id = ? AND sl.id > ?
           ORDER BY sl.id ASC
           LIMIT ?`,
        )
        .bind(companyId, afterId, limit),
    ),
    queryPagedById((afterId, limit) =>
      db
        .prepare(
          `SELECT ${EXPENSE_DOC_LITE_COLUMNS}
           FROM expense_documents
           WHERE company_id = ? AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
        .bind(companyId, afterId, limit),
    ),
    db
      .prepare(`SELECT ${FISCAL_PROFILE_COLUMNS} FROM fiscal_profiles WHERE company_id = ?`)
      .bind(companyId)
      .first<Record<string, unknown>>(),
  ]);

  const sales: Sale[] = salesRows.map((row) => ({
    id: Number(row.id),
    company_id: companyId,
    customer_id: row.customer_id == null ? null : Number(row.customer_id),
    number: String(row.number ?? ""),
    sold_at: toIso(row.sold_at),
    subtotal_cents: Number(row.subtotal_cents ?? 0),
    vat_cents: Number(row.vat_cents ?? 0),
    total_cents: Number(row.total_cents ?? 0),
    refunded_cents: Number(row.refunded_cents ?? 0),
    notes: String(row.notes ?? ""),
    status: String(row.status ?? "completed"),
  }));

  const saleLines: SaleLine[] = linesRows.map((row) => {
    const rawRate = Number(row.vat_rate ?? 21);
    return {
      id: Number(row.id),
      sale_id: Number(row.sale_id),
      product_id: Number(row.product_id),
      qty: Number(row.qty),
      returned_qty: Number(row.returned_qty ?? 0),
      unit_price_cents: Number(row.unit_price_cents ?? 0),
      vat_rate: (isVatRate(rawRate) ? rawRate : 21) as VatRate,
      line_base_cents: Number(row.line_base_cents),
      line_vat_cents: Number(row.line_vat_cents),
      line_total_cents: Number(row.line_total_cents),
    };
  });

  const expenses = expenseRows.map(formatExpenseDocument);
  const profile = profileRow ? formatFiscalProfile(profileRow) : null;

  return buildModel303Draft({
    company_id: companyId,
    from: fromStr,
    to: toStr,
    sales,
    saleLines,
    expenses,
    profile,
  });
}

async function resolveSessionAndCompany(
  ctx: RpcContext,
): Promise<{ session: AuthenticatedSession; companyId: number }> {
  const session = ctx.session ?? (await requireAuth(ctx.env, ctx.request, ctx.args));
  assertRpcAccess(ctx.cmd, session.user);
  const companyId = await requireActiveCompany(ctx.env, session.rawUser, session.token);
  return { session, companyId };
}

export async function handleFinanceRpc(ctx: RpcContext): Promise<unknown> {
  const { session, companyId } = await resolveSessionAndCompany(ctx);
  const db = ctx.env.DB;
  const args = ctx.args ?? {};

  switch (ctx.cmd) {
    case "list_expense_documents": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listExpenseDocumentsPage(db, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listExpenseDocumentsPage(db, companyId, cursor, limit),
      );
    }
    case "upsert_expense_document":
      return upsertExpenseDocumentRecord(
        db,
        companyId,
        session.user.id,
        (args.input as Record<string, unknown> | undefined) ?? {},
      );
    case "reanalyze_expense_document":
      return reanalyzeExpenseDocument(
        ctx.env,
        companyId,
        session.user.id,
        Number(args.id),
        ctx.request.signal,
      );
    case "approve_expense_document":
      return approveExpenseDocument(db, companyId, Number(args.id));
    case "list_expense_payments": {
      const expenseId = Number(args.expense_id);
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listExpensePaymentsPage(db, companyId, expenseId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listExpensePaymentsPage(db, companyId, expenseId, cursor, limit),
      );
    }
    case "add_expense_payment":
      return addExpensePayment(
        db,
        companyId,
        session.user.id,
        (args.input as ExpensePaymentInput | undefined) ?? ({} as ExpensePaymentInput),
      );
    case "list_invoices": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listInvoicesPage(db, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) => listInvoicesPage(db, companyId, cursor, limit));
    }
    case "issue_invoice":
      return issueInvoice(
        db,
        companyId,
        session.user.id,
        (args.input as InvoiceInput | undefined) ?? {},
      );
    case "cancel_invoice":
      return cancelInvoice(db, companyId, Number(args.id));
    case "list_invoice_payments": {
      const invoiceId = Number(args.invoice_id);
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listInvoicePaymentsPage(db, companyId, invoiceId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listInvoicePaymentsPage(db, companyId, invoiceId, cursor, limit),
      );
    }
    case "add_invoice_payment":
      return addInvoicePayment(
        db,
        companyId,
        session.user.id,
        (args.input as InvoicePaymentInput | undefined) ?? ({} as InvoicePaymentInput),
      );
    case "list_budgets": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listBudgetsPage(db, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) => listBudgetsPage(db, companyId, cursor, limit));
    }
    case "get_budget":
      return getBudget(db, companyId, Number(args.id));
    case "upsert_budget":
      return upsertBudget(
        db,
        companyId,
        session.user.id,
        (args.input as BudgetInput | undefined) ?? ({} as BudgetInput),
      );
    case "update_budget_status":
      return updateBudgetStatus(
        db,
        companyId,
        Number(args.id),
        args.status as BudgetStatus,
      );
    case "convert_budget_to_invoice":
      return convertBudgetToInvoice(db, companyId, session.user.id, Number(args.id));
    case "reopen_invoiced_budget":
      return reopenInvoicedBudget(db, companyId, Number(args.id));
    case "delete_budget":
      return deleteBudget(db, companyId, Number(args.id));
    case "list_verifactu_records": {
      const pageArgs = parsePaginationArgs(args);
      if (pageArgs.paginated) {
        return listVerifactuRecordsPage(db, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return listVerifactuRecords(db, companyId);
    }
    case "verify_verifactu_chain":
      return verifyVerifactuRecordsChain(await listVerifactuRecords(db, companyId));
    case "vat_summary":
      return vatSummary(db, companyId, String(args.from ?? ""), String(args.to ?? ""));
    case "list_fiscal_profiles":
      return listFiscalProfiles(db, companyId);
    case "upsert_fiscal_profile":
      requireAdmin(session.user);
      return upsertFiscalProfile(
        db,
        companyId,
        (args.input as Record<string, unknown> | undefined) ?? {},
      );
    case "model303_draft":
      return model303Draft(db, companyId, String(args.from ?? ""), String(args.to ?? ""));
    default:
      throw new HttpError(`Comando financiero no soportado: ${ctx.cmd}`, 400);
  }
}
