import { invoke } from "@tauri-apps/api/core";

export class RpcHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RpcHttpError";
    this.status = status;
  }
}
import type {
  AiChatResult,
  AiHealth,
  AiMessage,
  Budget,
  BudgetInput,
  BudgetStatus,
  AuthUser,
  CashInput,
  CashMovement,
  ProjectGrantIncomeInput,
  CompanyFinancingIncomeInput,
  ClientPortalProject,
  Company,
  CompanyInput,
  CreateInventoryMovementInput,
  CreateUserResult,
  Customer,
  CustomerInput,
  ExpenseDocument,
  ExpenseDocumentInput,
  ExpensePayment,
  ExpensePaymentInput,
  Employee,
  EmployeeInput,
  FiscalProfile,
  Invoice,
  InvoiceInput,
  InvoicePayment,
  InvoicePaymentInput,
  Model303Draft,
  OpenAiOAuthStatus,
  DashboardStats,
  InventoryMovement,
  LoginResult,
  Product,
  ProductInput,
  Payroll,
  PayrollInput,
  PluginAuditLogEntry,
  PluginConfig,
  PluginKey,
  PluginTestResult,
  PluginToolResult,
  Sale,
  SaleLineInput,
  Settings,
  StorageUploadInput,
  StorageUploadResult,
  StockBalance,
  StockLocation,
  TenantPlugin,
  Supplier,
  SupplierInput,
  UserInput,
  VatSummary,
  VerifactuRecord,
  Warehouse,
  WorkCategory,
  WorkItem,
  WorkItemFilters,
  WorkItemInput,
  WorkMember,
  WorkProject,
  WorkProjectInput,
  WorkProjectRequest,
} from "../types";
import { browserApi } from "./browser-store";
import { getToken, clearSession } from "../stores/session";
import { assertTokenForCommand, PUBLIC_COMMANDS } from "./guard";
import { remoteOperatorApi, remoteOperatorLogin, type RemoteOperatorConfig } from "./remote-operator";
import { uploadGoogleDriveFile } from "../storage/google-drive-client";

let remoteOperatorConfig: RemoteOperatorConfig | null = null;

/**
 * Web data plane selection:
 * - all browser environments default to the server/PostgreSQL API. Local
 *   storage is opt-in for isolated tests/demo only, never an implicit data
 *   plane for a real user session.
 * - VITE_CRM_MODE=local|central can explicitly override either default.
 */
export const WEB_DATA_MODE: "local" | "central" =
  // Vitest must remain hermetic even when the developer's .env selects the
  // central production data plane. Otherwise client integration tests try to
  // call a relative `/api/rpc` URL from Node and fail before exercising the
  // browser store.
  import.meta.env.MODE === "test"
    ? "local"
    : import.meta.env.VITE_CRM_MODE === "local" || import.meta.env.VITE_CRM_MODE === "central"
    ? import.meta.env.VITE_CRM_MODE
    : "central";

export function configureRemoteOperator(config: RemoteOperatorConfig | null) {
  remoteOperatorConfig = config ? { endpoint: config.endpoint, tenantCode: config.tenantCode } : null;
}

export function currentRemoteOperatorConfig() {
  return remoteOperatorConfig;
}

function requireRemoteConfig() {
  if (!remoteOperatorConfig) throw new Error("CRM central no configurado");
  return remoteOperatorConfig;
}

function remoteWriteUnavailable(): never {
  throw new Error("Esta escritura aún no está disponible en CRM central; no se ha guardado nada localmente.");
}

type PaginatedRpcPage<T> = {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
};

type RpcPageInput = {
  paginated: true;
  cursor?: string;
  limit: number;
};

const RPC_PAGE_LIMIT = 100;

async function collectRpcPages<T>(
  fetchPage: (page: RpcPageInput) => Promise<PaginatedRpcPage<T> | T[]>,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  do {
    const pageArgs: RpcPageInput = cursor
      ? { paginated: true, cursor, limit: RPC_PAGE_LIMIT }
      : { paginated: true, limit: RPC_PAGE_LIMIT };
    const result = await fetchPage(pageArgs);
    if (Array.isArray(result)) {
      return result;
    }
    if (Array.isArray(result?.items)) {
      all.push(...result.items);
    }
    const nextCursor =
      typeof result?.next_cursor === "string" && result.next_cursor ? result.next_cursor : null;
    if (!result?.has_more || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  } while (true);
  return all;
}

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function withToken(args?: Record<string, unknown>): Record<string, unknown> {
  const token = getToken();
  return { ...(args ?? {}), token: token ?? null };
}

async function localWhatsApp<T>(action: "status" | "login" | "logout" | "send" | "sync_expense", input: Record<string, unknown> = {}): Promise<T> {
  const token = getToken();
  if (!token) throw new Error("Sesión no iniciada");
  const response = await fetch("/api/whatsapp/local", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action, ...input }),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "WhatsApp no está disponible");
  return data as T;
}

async function callLocal<T>(cmd: string, args: Record<string, any>, token: string | null): Promise<T> {
  switch (cmd) {
    case "public_meta": return browserApi.public_meta() as T;
    case "login": return browserApi.login(args.username, args.password || args.pin) as Promise<T>;
    case "logout": return browserApi.logout(token) as T;
    case "session_me": return browserApi.session_me(token) as Promise<T>;
    case "list_companies": return browserApi.list_companies(token) as T;
    case "get_active_company": return browserApi.get_active_company(token) as T;
    case "set_active_company": return browserApi.set_active_company(args.company_id, token) as T;
    case "update_company_profile": return browserApi.update_company_profile(args.input, token) as T;
    case "create_company": return browserApi.create_company(args.input, token) as T;
    case "billing_by_company": return browserApi.billing_by_company(token) as T;
    case "group_financial_summary": return browserApi.group_financial_summary(token) as T;
    case "list_users": return browserApi.list_users(token) as Promise<T>;
    case "list_employees": throw new Error("Personal requiere el CRM central");
    case "upsert_employee": throw new Error("Personal requiere el CRM central");
    case "list_payrolls": throw new Error("Personal requiere el CRM central");
    case "upsert_payroll": throw new Error("Personal requiere el CRM central");
    case "upsert_user": return browserApi.upsert_user(args.input, token) as Promise<T>;
    case "change_own_pin": return browserApi.change_own_pin(args.current_pin, args.new_pin, token) as Promise<T>;
    case "complete_forced_password_change": return browserApi.complete_forced_password_change(args.current_password, args.new_password, token) as Promise<T>;
    case "list_products": return browserApi.list_products(!!args.active_only, token) as T;
    case "upsert_product": return browserApi.upsert_product(args.input, token) as T;
    // Supplier records are not part of the browser store yet. Keep local mode
    // isolated instead of falling through to the central database.
    case "list_suppliers": return [] as T;
    case "upsert_supplier": throw new Error("Los proveedores aún requieren el CRM central");
    case "adjust_stock": return browserApi.adjust_stock(args.product_id, args.delta, args.reason, token) as T;
    case "list_warehouses": return browserApi.list_warehouses(token) as T;
    case "list_stock_locations": return browserApi.list_stock_locations(args.warehouse_id, token) as T;
    case "list_stock_balances": return browserApi.list_stock_balances(args.filters, token) as T;
    case "list_inventory_movements": return browserApi.list_inventory_movements(args.filters, token) as T;
    case "create_inventory_movement": return browserApi.create_inventory_movement(args.input, token) as T;
    case "reverse_inventory_movement": return browserApi.reverse_inventory_movement(args.movement_id, args.reason, token) as T;
    case "list_customers": return browserApi.list_customers(token, args.company_id == null ? null : Number(args.company_id)) as T;
    case "upsert_customer": return browserApi.upsert_customer(args.input, token) as T;
    case "create_sale": return browserApi.create_sale(args.lines, args.customer_id, args.notes, token) as T;
    case "list_sales": return browserApi.list_sales(token) as T;
    case "get_sale": return browserApi.get_sale(args.id, token) as T;
    case "cancel_sale": return browserApi.cancel_sale(args.id, token) as T;
    case "return_sale_lines": return browserApi.return_sale_lines(args.id, args.lines ?? [], token) as T;
    case "list_cash_movements": return browserApi.list_cash_movements(token) as T;
    case "create_cash_movement": return browserApi.create_cash_movement(args.input, token) as T;
    case "sync_project_grant_income": return browserApi.sync_project_grant_income(args.input, token) as T;
    case "sync_company_financing_income": return browserApi.sync_company_financing_income(args.input, token) as T;
    case "get_cash_balance": return browserApi.get_cash_balance(token) as T;
    case "vat_summary": return browserApi.vat_summary(args.from, args.to, token) as T;
    case "list_fiscal_profiles": return browserApi.list_fiscal_profiles(token) as T;
    case "upsert_fiscal_profile": return browserApi.upsert_fiscal_profile(args.input, token) as T;
    case "model303_draft": return browserApi.model303_draft(args.from, args.to, token) as T;
    case "dashboard_stats": return browserApi.dashboard_stats(token) as T;
    case "get_settings": return browserApi.get_settings(token) as T;
    case "update_settings": return browserApi.update_settings(args.partial, token) as T;
    case "upload_project_file": return browserApi.upload_project_file(args.input, token) as Promise<T>;
    case "list_plugins": return browserApi.list_plugins(token) as Promise<T>;
    case "update_plugin": return browserApi.update_plugin(args.plugin_key, args.enabled, args.config, token, args.secret_action, args.secret) as Promise<T>;
    case "test_plugin": return browserApi.test_plugin(args.plugin_key, token) as Promise<T>;
    case "list_plugin_tools": return browserApi.list_plugin_tools(args.plugin_key, token) as Promise<T>;
    case "call_plugin_tool": return browserApi.call_plugin_tool(args.plugin_key, args.tool_name, args.arguments, !!args.confirmed, token) as Promise<T>;
    case "list_plugin_logs": return browserApi.list_plugin_logs(args.plugin_key, args.limit, token) as Promise<T>;
    case "ai_chat": return browserApi.ai_chat(args.messages, token) as Promise<T>;
    case "ollama_health": return browserApi.ollama_health(token) as Promise<T>;
    case "reset_demo": return browserApi.reset_demo(token) as Promise<T>;
    case "export_backup": return browserApi.export_backup(token) as Promise<T>;
    case "pre_migration_backup": return browserApi.pre_migration_backup(args.reason, token) as Promise<T>;
    case "restore_backup": return browserApi.restore_backup(args.raw, token) as Promise<T>;
    case "list_work_items": return browserApi.listWorkItems(args.filters, token) as Promise<T>;
    case "upsert_work_item": return browserApi.upsertWorkItem(args.input, token) as Promise<T>;
    case "submit_task_for_client_validation": throw new Error("La validación de cliente por WhatsApp requiere el CRM central");
    case "list_expense_documents": return browserApi.list_expense_documents(token) as T;
    case "upsert_expense_document": return browserApi.upsert_expense_document(args.input, token) as T;
    case "approve_expense_document": return browserApi.approve_expense_document(args.id, token) as T;
    case "list_invoices": return browserApi.list_invoices(token) as T;
    case "issue_invoice": return browserApi.issue_invoice(args.input, token) as T;
    case "cancel_invoice": return browserApi.cancel_invoice(args.id, token) as T;
    case "list_budgets": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "get_budget": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "upsert_budget": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "update_budget_status": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "convert_budget_to_invoice": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "reopen_invoiced_budget": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "delete_budget": throw new Error("Los presupuestos requieren PostgreSQL; no se usa localStorage");
    case "list_invoice_payments": return browserApi.list_invoice_payments(args.invoice_id, token) as T;
    case "add_invoice_payment": return browserApi.add_invoice_payment(args.input, token) as T;
    case "list_expense_payments": return browserApi.list_expense_payments(args.expense_id, token) as T;
    case "add_expense_payment": return browserApi.add_expense_payment(args.input, token) as T;
    case "list_verifactu_records": return browserApi.list_verifactu_records(token) as T;
    case "verify_verifactu_chain": return browserApi.verify_verifactu_chain(token) as T;
    case "archive_work_item": return browserApi.archiveWorkItem(args.id, token) as Promise<T>;
    case "list_work_projects": return browserApi.listWorkProjects(args.status_filter, token) as Promise<T>;
    case "get_work_project": return browserApi.getWorkProject(args.reference ?? args.id, token) as Promise<T>;
    case "upsert_work_project": return browserApi.upsertWorkProject(args.input, token) as Promise<T>;
    case "archive_work_project": return browserApi.archiveWorkProject(args.id, token) as Promise<T>;
    case "delete_project_work_items": return browserApi.deleteProjectWorkItems(args.project_id, args.item_ids, token) as Promise<T>;
    case "list_work_categories": return browserApi.listWorkCategories(token) as Promise<T>;
    case "upsert_work_category": return browserApi.upsertWorkCategory(args.input, token) as Promise<T>;
    case "rename_work_category": return browserApi.renameWorkCategory(args.id, args.name, token) as Promise<T>;
    case "merge_work_categories": return browserApi.mergeWorkCategory(args.source_category_id, args.target_category_id, token) as Promise<T>;
    case "archive_work_category": return browserApi.archiveWorkCategory(args.id, token) as Promise<T>;
    case "list_work_members": return browserApi.listWorkMembers(token) as Promise<T>;
    case "capture_dashboard_alert": return browserApi.captureDashboardAlert(args.input, token) as Promise<T>;
    default: throw new Error(`Comando local no soportado: ${cmd}`);
  }
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const payload = withToken(args);
  const token = (payload.token as string | null) ?? null;

  try {
    assertTokenForCommand(cmd, token);
  } catch (e) {
    clearSession();
    throw e;
  }

  if (!isTauri() && WEB_DATA_MODE === "local") {
    try {
      return await callLocal<T>(cmd, args ?? {}, token);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("Sesión") || msg.includes("sesión")) clearSession();
      throw e instanceof Error ? e : new Error(msg);
    }
  }

  if (isTauri()) {
    try {
      return await invoke<T>(cmd, payload);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes("Sesión") || msg.includes("sesión") || msg.includes("PIN")) {
        if (!PUBLIC_COMMANDS.has(cmd)) clearSession();
      }
      throw e instanceof Error ? e : new Error(msg);
    }
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    const response = await fetch("/api/rpc", {
      method: "POST",
      headers,
      body: JSON.stringify({ cmd, args }),
    });

    if (!response.ok) {
      const errData = (await response.json().catch(() => ({}))) as { error?: string };
      const errMsg = errData.error || `HTTP error! status: ${response.status}`;
      throw new RpcHttpError(errMsg, response.status);
    }

    return (await response.json()) as T;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes("Sesión") || msg.includes("sesión")) {
      clearSession();
    }
    throw e;
  }
}

export function supportsWorkManagement(): boolean {
  if (isTauri()) return false;
  if (currentRemoteOperatorConfig() != null) return false;
  return true;
}

/** Web central uses RPC; web local uses the paired loopback bridge. */
export function supportsOrcaWorker(): boolean {
  if (isTauri()) return false;
  if (currentRemoteOperatorConfig() != null) return false;
  return true;
}

export function usesLocalOrcaBridge(): boolean {
  return supportsOrcaWorker() && WEB_DATA_MODE === "local";
}

export const api = {
  publicMeta: () => call<{ shop_name: string }>("public_meta"),
  login: (username: string, password: string) =>
    call<LoginResult>("login", { username, password, pin: password }),
  loginRemote: (config: RemoteOperatorConfig, username: string, password: string) => {
    configureRemoteOperator(config);
    return remoteOperatorLogin(config, username, password);
  },
  logout: () => remoteOperatorConfig ? Promise.resolve() : call<void>("logout"),
  sessionMe: () => remoteOperatorConfig ? remoteOperatorApi.me(requireRemoteConfig(), getToken() ?? "") : call<AuthUser | null>("session_me"),
  whatsappStatus: () => WEB_DATA_MODE === "local" && !isTauri()
    ? localWhatsApp<{ connected: boolean; logged_in: boolean; device_id: string; phone?: string; user_phone: string }>("status")
    : call<{ connected: boolean; logged_in: boolean; device_id: string; phone?: string; user_phone: string; shared_from_company_id?: number | null; shared_from_company_name?: string | null; webhook_trace?: { at?: string; state?: string; error?: string; event?: string; reason?: string } | null }>("whatsapp_status"),
  whatsappAvailableLinks: () => WEB_DATA_MODE === "local" && !isTauri()
    ? Promise.resolve([] as { company_id: number; trade_name: string; phone: string }[])
    : call<{ company_id: number; trade_name: string; phone: string }[]>("whatsapp_available_links"),
  whatsappUseSharedLink: (sourceCompanyId: number) => WEB_DATA_MODE === "local" && !isTauri()
    ? Promise.reject(new Error("Compartir WhatsApp entre empresas requiere el CRM central"))
    : call<{ company_id: number; source_company_id: number; source_company_name: string; phone: string }>("whatsapp_use_shared_link", { source_company_id: sourceCompanyId }),
  whatsappLoginQr: () => WEB_DATA_MODE === "local" && !isTauri()
    ? localWhatsApp<{ qr_url: string; qr_data?: string }>("login")
    : call<{ qr_url: string; qr_data?: string }>("whatsapp_login_qr"),
  whatsappLogout: () => WEB_DATA_MODE === "local" && !isTauri()
    ? localWhatsApp<void>("logout")
    : call<void>("whatsapp_logout"),
  whatsappSend: (phone: string, message: string, confirmed = false) => WEB_DATA_MODE === "local" && !isTauri()
    ? localWhatsApp<{ ok: true; message_id?: string }>("send", { phone, message, confirmed })
    : call<{ ok: true; message_id?: string }>("whatsapp_send", { phone, message, confirmed }),
  listUsers: () =>
    collectRpcPages<AuthUser>((page) =>
      call<PaginatedRpcPage<AuthUser> | AuthUser[]>("list_users", page),
    ),
  listEmployees: () =>
    collectRpcPages<Employee>((page) =>
      call<PaginatedRpcPage<Employee> | Employee[]>("list_employees", page),
    ),
  upsertEmployee: (input: EmployeeInput) => call<Employee>("upsert_employee", { input }),
  listPayrolls: (employeeId?: number | null) =>
    collectRpcPages<Payroll>((page) =>
      call<PaginatedRpcPage<Payroll> | Payroll[]>(
        "list_payrolls",
        employeeId == null ? page : { employee_id: employeeId, ...page },
      ),
    ),
  upsertPayroll: (input: PayrollInput) => call<Payroll>("upsert_payroll", { input }),
  upsertUser: (input: UserInput) => call<CreateUserResult>("upsert_user", { input }),
  changeOwnPin: (currentPin: string, newPin: string) =>
    call<void>("change_own_pin", { current_pin: currentPin, new_pin: newPin }),
  completeForcedPasswordChange: (currentPassword: string, newPassword: string) =>
    call<AuthUser>("complete_forced_password_change", {
      current_password: currentPassword,
      new_password: newPassword,
    }),
  portalListProjects: () =>
    collectRpcPages<ClientPortalProject>((page) =>
      call<PaginatedRpcPage<ClientPortalProject> | ClientPortalProject[]>(
        "portal_list_projects",
        page,
      ),
    ),
  portalGetProject: (reference: string) => call<ClientPortalProject>("portal_get_project", { reference }),
  portalCreateRequest: (reference: string, input: Partial<WorkProjectRequest>) => call<WorkProjectRequest>("portal_create_request", { reference, input }),
  portalAddRequestMessage: (reference: string, requestId: string, text: string) => call<WorkProjectRequest>("portal_add_request_message", { reference, request_id: requestId, text }),
  portalValidateTask: (reference: string, taskId: number, decision: "approved" | "changes_requested", message = "") => call<ClientPortalProject>("portal_validate_task", { reference, task_id: taskId, decision, message }),

  listProducts: async (activeOnly = true) =>
    remoteOperatorConfig
      ? (await remoteOperatorApi.products(requireRemoteConfig(), getToken() ?? "")).filter(
          (product) => !activeOnly || product.active,
        )
      : collectRpcPages<Product>((page) =>
          call<PaginatedRpcPage<Product> | Product[]>("list_products", {
            active_only: activeOnly,
            ...page,
          }),
        ),
  upsertProduct: (input: ProductInput) => remoteOperatorConfig ? remoteOperatorApi.saveProduct(requireRemoteConfig(), getToken() ?? "", input) : call<Product>("upsert_product", { input }),
  listSuppliers: () =>
    collectRpcPages<Supplier>((page) =>
      call<PaginatedRpcPage<Supplier> | Supplier[]>("list_suppliers", page),
    ),
  upsertSupplier: (input: SupplierInput) => call<Supplier>("upsert_supplier", { input }),
  adjustStock: (productId: number, delta: number, reason: string) => remoteOperatorConfig ? remoteWriteUnavailable() : call<Product>("adjust_stock", { product_id: productId, delta, reason }),
  listCustomers: (companyId?: number | null) => remoteOperatorConfig
    ? remoteOperatorApi.customers(requireRemoteConfig(), getToken() ?? "")
    : collectRpcPages<Customer>((page) =>
        call<PaginatedRpcPage<Customer> | Customer[]>(
          "list_customers",
          companyId == null ? page : { company_id: companyId, ...page },
        ),
      ),
  upsertCustomer: (input: CustomerInput) => remoteOperatorConfig ? remoteOperatorApi.saveCustomer(requireRemoteConfig(), getToken() ?? "", input) : call<Customer>("upsert_customer", { input }),
  createSale: (lines: SaleLineInput[], customerId?: number | null, notes?: string) =>
    remoteOperatorConfig ? remoteOperatorApi.createSale(requireRemoteConfig(), getToken() ?? "", lines, customerId ?? null, notes ?? "") : call<Sale>("create_sale", {
      lines,
      customer_id: customerId ?? null,
      notes: notes ?? "",
    }),
  listSales: () => remoteOperatorConfig ? remoteOperatorApi.sales(requireRemoteConfig(), getToken() ?? "") : collectRpcPages<Sale>((page) =>
    call<PaginatedRpcPage<Sale> | Sale[]>("list_sales", page),
  ),
  getSale: (id: number) => remoteOperatorConfig ? remoteWriteUnavailable() : call<Sale>("get_sale", { id }),
  cancelSale: (id: number) => remoteOperatorConfig ? remoteWriteUnavailable() : call<Sale>("cancel_sale", { id }),
  returnSaleLines: (id: number, lines: { line_id: number; qty: number }[]) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<Sale>("return_sale_lines", { id, lines }),
  listCashMovements: () => remoteOperatorConfig ? remoteWriteUnavailable() : collectRpcPages<CashMovement>((page) =>
    call<PaginatedRpcPage<CashMovement> | CashMovement[]>("list_cash_movements", page),
  ),
  createCashMovement: (input: CashInput) => remoteOperatorConfig ? remoteWriteUnavailable() : call<CashMovement>("create_cash_movement", { input }),
  syncProjectGrantIncome: (input: ProjectGrantIncomeInput) => remoteOperatorConfig ? remoteWriteUnavailable() : call<CashMovement | null>("sync_project_grant_income", { input }),
  syncCompanyFinancingIncome: (input: CompanyFinancingIncomeInput) => remoteOperatorConfig ? remoteWriteUnavailable() : call<CashMovement | null>("sync_company_financing_income", { input }),
  listExpenseDocuments: () =>
    collectRpcPages<ExpenseDocument>((page) =>
      call<PaginatedRpcPage<ExpenseDocument> | ExpenseDocument[]>("list_expense_documents", page),
    ),
  upsertExpenseDocument: (input: ExpenseDocumentInput) => call<ExpenseDocument>("upsert_expense_document", { input }),
  reanalyzeExpenseDocument: (id: number) => call<ExpenseDocument>("reanalyze_expense_document", { id }),
  approveExpenseDocument: (id: number) => call<ExpenseDocument>("approve_expense_document", { id }),
  listInvoices: () =>
    collectRpcPages<Invoice>((page) =>
      call<PaginatedRpcPage<Invoice> | Invoice[]>("list_invoices", page),
    ),
  issueInvoice: (input: InvoiceInput) => call<Invoice>("issue_invoice", { input }),
  cancelInvoice: (id: number) => call<Invoice>("cancel_invoice", { id }),
  listBudgets: () =>
    collectRpcPages<Budget>((page) =>
      call<PaginatedRpcPage<Budget> | Budget[]>("list_budgets", page),
    ),
  getBudget: (id: number) => call<Budget>("get_budget", { id }),
  upsertBudget: (input: BudgetInput) => call<Budget>("upsert_budget", { input }),
  updateBudgetStatus: (id: number, status: BudgetStatus) => call<Budget>("update_budget_status", { id, status }),
  convertBudgetToInvoice: (id: number) => call<{ budget: Budget; invoice: Invoice }>("convert_budget_to_invoice", { id }),
  reopenInvoicedBudget: (id: number) => call<Budget>("reopen_invoiced_budget", { id }),
  deleteBudget: (id: number) => call<void>("delete_budget", { id }),
  listInvoicePayments: (invoiceId: number) =>
    collectRpcPages<InvoicePayment>((page) =>
      call<PaginatedRpcPage<InvoicePayment> | InvoicePayment[]>("list_invoice_payments", {
        invoice_id: invoiceId,
        ...page,
      }),
    ),
  addInvoicePayment: (input: InvoicePaymentInput) => call<InvoicePayment>("add_invoice_payment", { input }),
  listExpensePayments: (expenseId: number) =>
    collectRpcPages<ExpensePayment>((page) =>
      call<PaginatedRpcPage<ExpensePayment> | ExpensePayment[]>("list_expense_payments", {
        expense_id: expenseId,
        ...page,
      }),
    ),
  addExpensePayment: (input: ExpensePaymentInput) => call<ExpensePayment>("add_expense_payment", { input }),
  listVerifactuRecords: () =>
    collectRpcPages<VerifactuRecord>((page) =>
      call<PaginatedRpcPage<VerifactuRecord> | VerifactuRecord[]>("list_verifactu_records", page),
    ),
  verifyVerifactuChain: () => call<{ ok: boolean; error?: string }>("verify_verifactu_chain"),
  syncWhatsAppExpense: async (kind: ExpenseDocument["kind"] = "invoice") => {
    if (WEB_DATA_MODE === "local" && !isTauri()) {
      const input = await localWhatsApp<ExpenseDocumentInput & { status?: ExpenseDocument["status"] }>("sync_expense", { kind });
      return browserApi.upsert_expense_document(input, getToken());
    }
    return call<ExpenseDocument>("sync_whatsapp_expense", { kind });
  },
  getCashBalance: () => remoteOperatorConfig ? remoteWriteUnavailable() : call<number>("get_cash_balance"),
  vatSummary: (from: string, to: string) => remoteOperatorConfig ? remoteWriteUnavailable() : call<VatSummary>("vat_summary", { from, to }),
  listFiscalProfiles: () => call<FiscalProfile[]>("list_fiscal_profiles"),
  upsertFiscalProfile: (input: Partial<FiscalProfile>) => call<FiscalProfile>("upsert_fiscal_profile", { input }),
  model303Draft: (from: string, to: string) => call<Model303Draft>("model303_draft", { from, to }),
  dashboardStats: () => remoteOperatorConfig ? remoteOperatorApi.dashboard(requireRemoteConfig(), getToken() ?? "") : call<DashboardStats>("dashboard_stats"),
  getSettings: () => call<Settings>("get_settings"),
  updateSettings: (partial: Partial<Settings>) =>
    call<Settings>("update_settings", { partial }),
  uploadProjectFile: (input: StorageUploadInput, folderId = "") =>
    uploadGoogleDriveFile(input, folderId),
  aiChat: (messages: AiMessage[]) => call<AiChatResult>("ai_chat", { messages }),
  ollamaHealth: () => call<AiHealth>("ollama_health"),
  openaiOAuthStatus: async (): Promise<OpenAiOAuthStatus> => {
    if (!isTauri() && WEB_DATA_MODE === "local") {
      const origin = typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1";
      return {
        connected: false,
        account_email: "",
        has_direct_plan_scope: false,
        expires_at: null,
        redirect_uri: `${origin}/api/ai/openai/callback`,
        client_id_configured: false,
        mode: "dynamic",
        encryption_key_configured: false,
      };
    }
    const token = getToken();
    if (!token) throw new Error("Sesión no iniciada");
    const response = await fetch("/api/ai/openai/status", {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    const data = (await response.json().catch(() => ({}))) as OpenAiOAuthStatus & { error?: string };
    if (!response.ok) throw new Error(data.error || "No se pudo consultar el estado OAuth de ChatGPT");
    return data;
  },
  openaiOAuthConnect: async (): Promise<{ authorization_url: string; redirect_uri: string; mode: string }> => {
    if (isTauri() || WEB_DATA_MODE === "local") {
      throw new Error("El inicio de sesión OAuth con ChatGPT requiere el servidor web / Cloudflare");
    }
    const token = getToken();
    if (!token) throw new Error("Sesión no iniciada");
    const response = await fetch("/api/ai/openai/connect", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await response.json().catch(() => ({}))) as {
      authorization_url?: string;
      redirect_uri?: string;
      mode?: string;
      error?: string;
    };
    if (!response.ok || !data.authorization_url) {
      throw new Error(data.error || "No se pudo iniciar OAuth con ChatGPT");
    }
    return {
      authorization_url: data.authorization_url,
      redirect_uri: data.redirect_uri ?? "",
      mode: data.mode ?? "dynamic",
    };
  },
  openaiOAuthDisconnect: async (): Promise<void> => {
    if (isTauri() || WEB_DATA_MODE === "local") return;
    const token = getToken();
    if (!token) throw new Error("Sesión no iniciada");
    const response = await fetch("/api/ai/openai/disconnect", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) throw new Error(data.error || "No se pudo desconectar ChatGPT");
  },
  resetDemo: () => remoteOperatorConfig ? remoteWriteUnavailable() : call<void>("reset_demo"),
  exportBackup: () => call<unknown>("export_backup"),
  preMigrationBackup: (reason: string) =>
    call<unknown>("pre_migration_backup", { reason }),
  restoreBackup: (raw: unknown) => call<{ imported: Record<string, number> }>("restore_backup", { raw }),
  listCompanies: (includeAll = false) =>
    collectRpcPages<Company>((page) =>
      call<PaginatedRpcPage<Company> | Company[]>("list_companies", {
        include_all: includeAll,
        ...page,
      }),
    ),
  getActiveCompany: () => call<Company | null>("get_active_company"),
  setActiveCompany: (companyId: number) =>
    call<Company>("set_active_company", { company_id: companyId }),
  updateCompanyProfile: (input: Partial<Pick<Company, "logo_data_url" | "legal_name" | "trade_name" | "nif" | "kind" | "entity_type" | "address" | "postal_code" | "city" | "province" | "country" | "email" | "phone">>) =>
    call<Company>("update_company_profile", { input }),
  createCompany: (input: CompanyInput) => call<Company>("create_company", { input }),
  billingByCompany: () =>
    call<
      {
        company_id: number;
        code: string;
        trade_name: string;
        sales_count: number;
        total_cents: number;
      }[]
    >("billing_by_company"),
  groupFinancialSummary: () => call<import("../types").CompanyFinancialSummary[]>("group_financial_summary"),
  listPlugins: () => call<TenantPlugin[]>("list_plugins"),
  updatePlugin: (
    pluginKey: PluginKey,
    enabled: boolean,
    config: PluginConfig,
    secretAction?: "save" | "replace" | "remove" | "keep",
    secret?: string,
  ) =>
    call<TenantPlugin>("update_plugin", {
      plugin_key: pluginKey,
      enabled,
      config,
      secret_action: secretAction,
      secret,
    }),
  testPlugin: (pluginKey: PluginKey) =>
    call<PluginTestResult>("test_plugin", { plugin_key: pluginKey }),
  listPluginTools: (pluginKey: PluginKey) =>
    call<any[]>("list_plugin_tools", { plugin_key: pluginKey }),
  callPluginTool: (
    pluginKey: PluginKey,
    toolName: string,
    args: Record<string, unknown>,
    confirmed = false,
  ) => call<PluginToolResult>("call_plugin_tool", {
    plugin_key: pluginKey,
    tool_name: toolName,
    arguments: args,
    confirmed,
  }),
  listPluginLogs: (pluginKey: PluginKey, limit = 20) =>
    call<PluginAuditLogEntry[]>("list_plugin_logs", { plugin_key: pluginKey, limit }),
  supportsWorkManagement,
  listWorkProjects: (statusFilter?: string) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<WorkProject>((page) =>
          call<PaginatedRpcPage<WorkProject> | WorkProject[]>("list_work_projects", {
            status_filter: statusFilter,
            ...page,
          }),
        ),
  getWorkProject: (reference: number | string) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("get_work_project", { reference }),
  upsertWorkProject: (input: WorkProjectInput) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("upsert_work_project", { input }),
  archiveWorkProject: (id: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("archive_work_project", { id }),
  deleteProjectWorkItems: (projectId: number, itemIds?: number[]) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<number>("delete_project_work_items", { project_id: projectId, item_ids: itemIds }),

  list_work_projects: (statusFilter?: string) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<WorkProject>((page) =>
          call<PaginatedRpcPage<WorkProject> | WorkProject[]>("list_work_projects", {
            status_filter: statusFilter,
            ...page,
          }),
        ),
  get_work_project: (reference: number | string) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("get_work_project", { reference }),
  upsert_work_project: (input: WorkProjectInput) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("upsert_work_project", { input }),
  archive_work_project: (id: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkProject>("archive_work_project", { id }),
  delete_project_work_items: (projectId: number, itemIds?: number[]) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<number>("delete_project_work_items", { project_id: projectId, item_ids: itemIds }),

  listWorkItems: (filters?: WorkItemFilters) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<WorkItem>((page) =>
          call<PaginatedRpcPage<WorkItem> | WorkItem[]>("list_work_items", {
            filters,
            ...page,
          }),
        ),
  upsertWorkItem: (input: WorkItemInput) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkItem>("upsert_work_item", { input }),
  submitTaskForClientValidation: (taskId: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkItem & { client_notification?: { notified: number; failed: number; warning?: string } }>("submit_task_for_client_validation", { task_id: taskId }),
  archiveWorkItem: (id: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkItem>("archive_work_item", { id }),
  listWorkCategories: () =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<WorkCategory>((page) =>
          call<PaginatedRpcPage<WorkCategory> | WorkCategory[]>("list_work_categories", page),
        ),
  upsertWorkCategory: (input: { id?: number | null; name: string; color?: string }) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkCategory>("upsert_work_category", { input }),
  renameWorkCategory: (id: number, name: string) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkCategory>("upsert_work_category", { input: { id, name } }),
  mergeWorkCategories: (sourceCategoryId: number, targetCategoryId: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<void>("merge_work_categories", { source_category_id: sourceCategoryId, target_category_id: targetCategoryId }),
  mergeWorkCategory: (sourceId: number, targetId: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkCategory>("merge_work_categories", { source_category_id: sourceId, target_category_id: targetId }),
  archiveWorkCategory: (id: number) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkCategory>("archive_work_category", { id }),
  listWorkMembers: () =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<WorkMember>((page) =>
          call<PaginatedRpcPage<WorkMember> | WorkMember[]>("list_work_members", page),
        ),
  captureDashboardAlert: (input: { alertId: string; title: string; detail: string; href: string }) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<WorkItem>("capture_dashboard_alert", { input }),
  listWarehouses: () =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<Warehouse>((page) =>
          call<PaginatedRpcPage<Warehouse> | Warehouse[]>("list_warehouses", page),
        ),
  listStockLocations: (warehouseId?: number) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<StockLocation>((page) =>
          call<PaginatedRpcPage<StockLocation> | StockLocation[]>("list_stock_locations", {
            warehouse_id: warehouseId,
            ...page,
          }),
        ),
  listStockBalances: (filters?: { product_id?: number; location_id?: number }) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<StockBalance>((page) =>
          call<PaginatedRpcPage<StockBalance> | StockBalance[]>("list_stock_balances", {
            filters,
            ...page,
          }),
        ),
  listInventoryMovements: (filters?: { product_id?: number; location_id?: number; limit?: number }) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : filters?.limit != null
        ? call<InventoryMovement[]>("list_inventory_movements", { filters })
        : collectRpcPages<InventoryMovement>((page) =>
            call<PaginatedRpcPage<InventoryMovement> | InventoryMovement[]>(
              "list_inventory_movements",
              { filters, ...page },
            ),
          ),
  createInventoryMovement: (input: CreateInventoryMovementInput) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<InventoryMovement>("create_inventory_movement", { input }),
  reverseInventoryMovement: (movementId: number, reason?: string) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<InventoryMovement>("reverse_inventory_movement", { movement_id: movementId, reason }),

  list_warehouses: () =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<Warehouse>((page) =>
          call<PaginatedRpcPage<Warehouse> | Warehouse[]>("list_warehouses", page),
        ),
  list_stock_locations: (warehouse_id?: number) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<StockLocation>((page) =>
          call<PaginatedRpcPage<StockLocation> | StockLocation[]>("list_stock_locations", {
            warehouse_id,
            ...page,
          }),
        ),
  list_stock_balances: (filters?: { product_id?: number; location_id?: number }) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : collectRpcPages<StockBalance>((page) =>
          call<PaginatedRpcPage<StockBalance> | StockBalance[]>("list_stock_balances", {
            filters,
            ...page,
          }),
        ),
  list_inventory_movements: (filters?: { product_id?: number; location_id?: number; limit?: number }) =>
    remoteOperatorConfig
      ? remoteWriteUnavailable()
      : filters?.limit != null
        ? call<InventoryMovement[]>("list_inventory_movements", { filters })
        : collectRpcPages<InventoryMovement>((page) =>
            call<PaginatedRpcPage<InventoryMovement> | InventoryMovement[]>(
              "list_inventory_movements",
              { filters, ...page },
            ),
          ),
  create_inventory_movement: (input: CreateInventoryMovementInput) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<InventoryMovement>("create_inventory_movement", { input }),
  reverse_inventory_movement: (movement_id: number, reason?: string) =>
    remoteOperatorConfig ? remoteWriteUnavailable() : call<InventoryMovement>("reverse_inventory_movement", { movement_id, reason }),
  isTauri,
};
