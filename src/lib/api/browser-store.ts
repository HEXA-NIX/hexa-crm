/**
 * Browser fallback store (localStorage) for `vite dev` without Tauri.
 * Same surface as Rust commands so the UI works offline in the browser.
 */
import type {
  AiChatResult,
  AiHealth,
  AiMessage,
  AuthUser,
  CashInput,
  CashMovement,
  ProjectGrantIncomeInput,
  CompanyFinancingIncomeInput,
  Company,
  CompanyInput,
  CompanyMember,
  CreateInventoryMovementInput,
  CreateUserResult,
  Customer,
  CustomerInput,
  ExpenseDocument,
  ExpenseDocumentInput,
  ExpensePayment,
  ExpensePaymentInput,
  FiscalProfile,
  Invoice,
  InvoiceInput,
  InvoicePayment,
  InvoicePaymentInput,
  Model303Draft,
  DashboardStats,
  InventoryMovement,
  InventoryMovementType,
  InventoryReason,
  LoginResult,
  PluginAuditLogEntry,
  PluginConfig,
  PluginKey,
  PluginLogResult,
  PluginTestResult,
  PluginToolResult,
  Product,
  ProductInput,
  Sale,
  SaleLineInput,
  Settings,
  StorageUploadInput,
  StorageUploadResult,
  StockBalance,
  StockLocation,
  TenantPlugin,
  UserInput,
  UserRole,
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
  WorkStatus,
} from "../types";
import { buildModel303Draft } from "../taxes/model303";
import { deriveTaxModels, normalizeTaxSetup } from "../taxes/models";
import { buildInvoiceFromSale, buildManualInvoice, buildRectifyingInvoice } from "../invoicing/invoice";
import { createVerifactuRecord, verifyVerifactuChain } from "../verifactu/records";
import {
  PLUGIN_CATALOG,
  listStripeTools,
  pluginDefinition,
  redactSensitive,
  sanitizePluginConfig,
  stripeToolAccess,
} from "../plugins/catalog";
import {
  billingByCompany,
  canAccessCompany,
  companiesForUser,
  filterByCompanyId,
  pickDefaultCompanyId,
  seedCompanies,
  seedCompanyMembers,
} from "../company/context";
import { normalizeProjectDocuments, validateProjectDocuments } from "../projects/project-documents";
import { normalizeProjectBrief, normalizeProjectPrd, normalizeTechStack } from "../projects/project-brief";
import { normalizeProjectManagement } from "../projects/management";
import { validateProjectLogo } from "../projects/project-logo";
import { validateUserAvatar } from "../users/user-avatar";
import { decodeBase64File, testGoogleDrive, uploadToGoogleDrive } from "../storage/google-drive";
import type { VatRate } from "../vat";
import { isVatRate, splitInclusive } from "../vat";
import { hashCredential, hashPin, validatePin, verifyCredential } from "../auth/pin";
import {
  clearTempCredentialFields,
  generateTempPassword,
  issueTempCredentialFields,
  shouldRejectExpiredTemp,
  validatePermanentPassword,
} from "../auth/password-policy";
import { countsInBusinessTotals, planCancelSale } from "../sales/cancel-sale";
import {
  netSaleTotalCents,
  planPartialReturn,
  remainingLineAmounts,
  type ReturnLineRequest,
} from "../sales/partial-return";
import { extractOllamaReply, ollamaChatBody } from "../ai/ollama-reply";
import {
  createBackupEnvelope,
  createPreMigrationBackup,
  validateBackup,
  type BackupEnvelope,
} from "../backup/backup";

const KEY = "hexa-crm-store-v7";
/** Legacy localStorage keys (pre-rename) — read once, then persist under KEY. */
const LEGACY_STORE_KEYS = [
  "hexa-crm-store-v6",
  "hexa-crm-store-v5",
  "nix-c-store-v5",
  "nix-c-store-v4",
  "nix-c-store-v3",
  "nix-c-store-v2",
  "nix-c-store-v1",
] as const;

/** In-memory fallback when localStorage is unavailable (tests / SSR). */
import {
  validateProductPublicationInvariants,
  resolveDefaultsForNewProduct,
} from "../inventory/publication-rules";

let memoryStore: Store | null = null;

type StoredUser = AuthUser & { pin_hash: string };

type SessionRec = {
  user_id: number;
  created_at: string;
  active_company_id: number | null;
};

type StoredTenantPlugin = {
  company_id: number;
  plugin_key: PluginKey;
  enabled: boolean;
  config: PluginConfig;
  secret_configured?: boolean;
  last_error?: string | null;
  updated_at?: string | null;
};

type StoredPluginAuditLog = {
  id: number;
  company_id: number;
  user_id: number | null;
  plugin_key: PluginKey;
  action: string;
  tool_name?: string | null;
  result: PluginLogResult;
  summary?: string | null;
  created_at: string;
};

type Store = {
  companies: Company[];
  company_members: CompanyMember[];
  products: Product[];
  customers: Customer[];
  sales: Sale[];
  saleLines: NonNullable<Sale["lines"]>;
  cash: CashMovement[];
  expenses: ExpenseDocument[];
  invoices: Invoice[];
  invoicePayments: InvoicePayment[];
  expensePayments: ExpensePayment[];
  verifactuRecords: VerifactuRecord[];
  fiscalProfiles: FiscalProfile[];
  stockMovements: {
    id: number;
    product_id: number;
    delta: number;
    reason: string;
    created_at: string;
  }[];
  warehouses: Warehouse[];
  stockLocations: StockLocation[];
  stockBalances: StockBalance[];
  inventoryMovements: InventoryMovement[];
  workCategories: WorkCategory[];
  workProjects: WorkProject[];
  workItems: WorkItem[];
  tenantPlugins?: StoredTenantPlugin[];
  pluginAuditLogs?: StoredPluginAuditLog[];
  users: StoredUser[];
  sessions: Record<string, SessionRec>;
  settings: Settings;
  seq: {
    product: number;
    customer: number;
    sale: number;
    line: number;
    cash: number;
    expense: number;
    invoice: number;
    invoicePayment: number;
    expensePayment: number;
    verifactuRecord: number;
    stock: number;
    user: number;
    company: number;
    workCategory: number;
    workProject: number;
    workItem: number;
    warehouse: number;
    stockLocation: number;
    inventoryMovement: number;
    pluginAuditLog: number;
  };
};

function now() {
  return new Date().toISOString();
}

function appendVerifactuRecord(s: Store, invoice: Invoice, recordType: "alta" | "anulacion") {
  const profile = s.fiscalProfiles.find((candidate) => candidate.company_id === invoice.company_id);
  if (!profile || (profile.verifactu_mode ?? "disabled") === "disabled") return;
  const previous = s.verifactuRecords
    .filter((record) => record.company_id === invoice.company_id)
    .sort((a, b) => b.id - a.id)[0]?.hash ?? "";
  const draft = createVerifactuRecord({ invoice, profile, recordType, previousHash: previous });
  if (!draft) return;
  s.seq.verifactuRecord += 1;
  s.verifactuRecords.push({ id: s.seq.verifactuRecord, ...draft });
}

function defaultSettings(): Settings {
  return {
    shop_name: "Mi Tienda",
    ollama_model: "qwen3.5:4b",
    ollama_url: "http://127.0.0.1:11434",
    ai_provider: "auto",
    openai_model: "gpt-5.4-mini",
    openai_base_url: "https://api.openai.com/v1",
    openai_oauth_client_id: "",
    default_vat: 21,
    idle_timeout_minutes: 15,
    last_backup_at: null,
    monthly_economic_goals: {},
    company_financing: { founders: [], investors: [], rounds: [], loans: [] },
  };
}

async function defaultUsers(t: string): Promise<StoredUser[]> {
  return [
    {
      id: 1,
      username: "admin",
      display_name: "Administrador",
      phone: "",
      role: "admin",
      active: true,
      created_at: t,
      pin_hash: await hashPin("1234"),
      must_change_password: false,
      temp_password_issued_at: null,
    },
    {
      id: 2,
      username: "cajero",
      display_name: "Cajero",
      phone: "",
      role: "cajero",
      active: true,
      created_at: t,
      pin_hash: await hashPin("0000"),
      must_change_password: false,
      temp_password_issued_at: null,
    },
  ];
}

function seed(): Store {
  const t = now();
  const companies = seedCompanies(t);
  const products: Product[] = [
    {
      id: 1,
      company_id: 1,
      sku: "CAF-001",
      name: "Café de especialidad 250g",
      description: "Tueste medio, origen Colombia",
      category: "Alimentación",
      stock: 40,
      min_stock: 10,
      cost_cents: 450,
      price_cents: 990,
      vat_rate: 10,
      supplier_name: "Cafés Sierra",
      supplier_contact: "Pedidos mayorista",
      supplier_email: "pedidos@cafes-sierra.example",
      fulfillment_mode: "own_stock",
      stock_location: "Almacén principal",
      condition_code: "new",
      active: true,
      created_at: t,
      updated_at: t,
    },
    {
      id: 2,
      company_id: 1,
      sku: "LIB-021",
      name: "Libro de cocina mediterránea",
      description: "Edición tapa blanda",
      category: "Libros",
      stock: 12,
      min_stock: 5,
      cost_cents: 900,
      price_cents: 1890,
      vat_rate: 4,
      supplier_name: "Distribuciones Lector",
      fulfillment_mode: "own_stock",
      stock_location: "Almacén principal",
      condition_code: "new",
      active: true,
      created_at: t,
      updated_at: t,
    },
    {
      id: 3,
      company_id: 1,
      sku: "TEC-110",
      name: "Auriculares Bluetooth",
      description: "Cancelación de ruido",
      category: "Tecnología",
      stock: 8,
      min_stock: 4,
      cost_cents: 2500,
      price_cents: 4990,
      vat_rate: 21,
      supplier_name: "Tecnología Directa",
      supplier_contact: "Canal retail",
      supplier_email: "retail@tecnologia-directa.example",
      fulfillment_mode: "supplier_dropship",
      stock_location: "Proveedor (dropshipping)",
      condition_code: "new",
      active: true,
      created_at: t,
      updated_at: t,
    },
    {
      id: 4,
      company_id: 1,
      sku: "ALI-050",
      name: "Miel artesanal 500g",
      description: "Producción local",
      category: "Alimentación",
      stock: 3,
      min_stock: 6,
      cost_cents: 350,
      price_cents: 750,
      vat_rate: 10,
      supplier_name: "Mieles del Valle",
      fulfillment_mode: "own_stock",
      stock_location: "Tienda",
      condition_code: "new",
      active: true,
      created_at: t,
      updated_at: t,
    },
  ];

  return {
    companies,
    company_members: [],
    products,
    customers: [
      {
        id: 1,
        company_id: 1,
        name: "Cliente contado",
        email: "",
        phone: "",
        nif: "",
        notes: "Cliente genérico",
        created_at: t,
      },
    ],
    sales: [],
    saleLines: [],
    cash: [],
    expenses: [],
    invoices: [],
    invoicePayments: [],
    expensePayments: [],
    verifactuRecords: [],
    fiscalProfiles: [],
    stockMovements: [],
    warehouses: [],
    stockLocations: [],
    stockBalances: [],
    inventoryMovements: [],
    workCategories: [],
    workProjects: [],
    workItems: [],
    tenantPlugins: [],
    pluginAuditLogs: [],
    users: [],
    sessions: {},
    settings: defaultSettings(),
    seq: {
      product: 4,
      customer: 1,
      sale: 0,
      line: 0,
      cash: 0,
      expense: 0,
      invoice: 0,
      invoicePayment: 0,
      expensePayment: 0,
      verifactuRecord: 0,
      stock: 0,
      user: 0,
      company: 2,
      workCategory: 0,
      workProject: 0,
      workItem: 0,
      warehouse: 0,
      stockLocation: 0,
      inventoryMovement: 0,
      pluginAuditLog: 0,
    },
  };
}

function normalizeUser(u: StoredUser): StoredUser {
  return {
    ...u,
    phone: u.phone ?? "",
    avatar_data_url: u.avatar_data_url ?? "",
    must_change_password: !!u.must_change_password,
    temp_password_issued_at: u.temp_password_issued_at ?? null,
  };
}

function newProjectUid(): string {
  return globalThis.crypto?.randomUUID?.() ??
    `00000000-0000-4000-8000-${Date.now().toString(16).padStart(12, "0").slice(-12)}`;
}

function normalizeWorkProject(project: WorkProject): WorkProject {
  return {
    ...project,
    uid: project.uid || newProjectUid(),
    project_type: project.project_type ?? (project.customer_id != null ? "client" : "own"),
    client_company_id: project.client_company_id ?? null,
    task_company_id: project.task_company_id ?? project.company_id,
    customer_id: project.customer_id ?? null,
    value_cents: project.value_cents ?? 0,
    monthly_estimate_cents: project.monthly_estimate_cents ?? 0,
    revenue_target_date: project.revenue_target_date ?? null,
    revenue_milestones: project.revenue_milestones ?? [],
    documents: Array.isArray(project.documents) ? project.documents : [],
    prd: normalizeProjectPrd(project.prd),
    tech_stack: normalizeTechStack(project.tech_stack),
    brief: normalizeProjectBrief(project.brief, project.tech_stack),
    management: normalizeProjectManagement(project.management),
    logo_data_url: project.logo_data_url ?? "",
  };
}

function load(): Store {
  if (typeof localStorage === "undefined") {
    if (!memoryStore) memoryStore = seed();
    memoryStore.users = memoryStore.users.map(normalizeUser);
    if (!memoryStore.warehouses) memoryStore.warehouses = [];
    if (!memoryStore.stockLocations) memoryStore.stockLocations = [];
    if (!memoryStore.stockBalances) memoryStore.stockBalances = [];
    if (!memoryStore.inventoryMovements) memoryStore.inventoryMovements = [];
    if (!memoryStore.workCategories) memoryStore.workCategories = [];
    if (!memoryStore.workProjects) memoryStore.workProjects = [];
    else memoryStore.workProjects = memoryStore.workProjects.map(normalizeWorkProject);
    if (!memoryStore.workItems) memoryStore.workItems = [];
    else memoryStore.workItems = memoryStore.workItems.map((item) => ({ ...item, parent_id: item.parent_id ?? null }));
    if (!memoryStore.tenantPlugins) memoryStore.tenantPlugins = [];
    if (!memoryStore.pluginAuditLogs) memoryStore.pluginAuditLogs = [];
    if (!memoryStore.fiscalProfiles) memoryStore.fiscalProfiles = [];
    if (!memoryStore.invoices) memoryStore.invoices = [];
    if (!memoryStore.invoicePayments) memoryStore.invoicePayments = [];
    if (!memoryStore.expensePayments) memoryStore.expensePayments = [];
    if (!memoryStore.verifactuRecords) memoryStore.verifactuRecords = [];
    if (memoryStore.seq.expensePayment == null) memoryStore.seq.expensePayment = memoryStore.expensePayments.length;
    if (memoryStore.seq.verifactuRecord == null) memoryStore.seq.verifactuRecord = memoryStore.verifactuRecords.length;
    if (memoryStore.seq.invoicePayment == null) memoryStore.seq.invoicePayment = memoryStore.invoicePayments.length;
    if (memoryStore.seq.warehouse == null) memoryStore.seq.warehouse = 0;
    if (memoryStore.seq.stockLocation == null) memoryStore.seq.stockLocation = 0;
    if (memoryStore.seq.inventoryMovement == null) memoryStore.seq.inventoryMovement = 0;
    if (memoryStore.seq.workCategory == null) memoryStore.seq.workCategory = 0;
    if (memoryStore.seq.workProject == null) memoryStore.seq.workProject = 0;
    if (memoryStore.seq.workItem == null) memoryStore.seq.workItem = 0;
    if (memoryStore.seq.pluginAuditLog == null) memoryStore.seq.pluginAuditLog = 0;
    if (memoryStore.seq.invoice == null) memoryStore.seq.invoice = memoryStore.invoices.length;
    return memoryStore;
  }
  let raw = localStorage.getItem(KEY);
  if (!raw) {
    for (const legacy of LEGACY_STORE_KEYS) {
      raw = localStorage.getItem(legacy);
      if (raw) break;
    }
  }
  if (!raw) {
    const s = seed();
    save(s);
    return s;
  }
  try {
    const parsed = JSON.parse(raw) as Store;
    if (!parsed.users) parsed.users = [];
    else parsed.users = parsed.users.map(normalizeUser);
    if (parsed.products) {
      parsed.products = parsed.products.map((pr: any) => ({
        ...pr,
        category: pr.category ?? "",
      }));
    }
    if (!parsed.sessions) parsed.sessions = {};
    if (!parsed.companies) parsed.companies = [];
    if (!parsed.company_members) parsed.company_members = [];
    if (!parsed.warehouses) parsed.warehouses = [];
    if (!parsed.stockLocations) parsed.stockLocations = [];
    if (!parsed.stockBalances) parsed.stockBalances = [];
    if (!parsed.inventoryMovements) parsed.inventoryMovements = [];
    if (!parsed.workCategories) parsed.workCategories = [];
    if (!parsed.workProjects) parsed.workProjects = [];
    else parsed.workProjects = parsed.workProjects.map(normalizeWorkProject);
    if (!parsed.workItems) parsed.workItems = [];
    else parsed.workItems = parsed.workItems.map((item) => ({ ...item, parent_id: item.parent_id ?? null }));
    if (!parsed.tenantPlugins) parsed.tenantPlugins = [];
    if (!parsed.pluginAuditLogs) parsed.pluginAuditLogs = [];
    if (!parsed.expenses) parsed.expenses = [];
    if (!parsed.fiscalProfiles) parsed.fiscalProfiles = [];
    if (!parsed.invoices) parsed.invoices = [];
    if (!parsed.invoicePayments) parsed.invoicePayments = [];
    if (!parsed.expensePayments) parsed.expensePayments = [];
    if (!parsed.verifactuRecords) parsed.verifactuRecords = [];
    if (!parsed.seq) {
      parsed.seq = {
        product: 0,
        customer: 0,
        sale: 0,
        line: 0,
        cash: 0,
        expense: 0,
        invoice: 0,
        invoicePayment: 0,
        expensePayment: 0,
        verifactuRecord: 0,
        stock: 0,
        user: 0,
        company: 0,
        workCategory: 0,
        workProject: 0,
        workItem: 0,
        warehouse: 0,
        stockLocation: 0,
        inventoryMovement: 0,
        pluginAuditLog: 0,
      };
    }
    if (parsed.seq.user == null) parsed.seq.user = parsed.users.length;
    if (parsed.seq.expense == null) parsed.seq.expense = parsed.expenses.length;
    if (parsed.seq.invoice == null) parsed.seq.invoice = parsed.invoices.length;
    if (parsed.seq.invoicePayment == null) parsed.seq.invoicePayment = parsed.invoicePayments.length;
    if (parsed.seq.expensePayment == null) parsed.seq.expensePayment = parsed.expensePayments.length;
    if (parsed.seq.verifactuRecord == null) parsed.seq.verifactuRecord = parsed.verifactuRecords.length;
    if (parsed.seq.company == null) parsed.seq.company = parsed.companies?.length ?? 0;
    if (parsed.seq.warehouse == null) parsed.seq.warehouse = parsed.warehouses.length;
    if (parsed.seq.stockLocation == null) parsed.seq.stockLocation = parsed.stockLocations.length;
    if (parsed.seq.inventoryMovement == null) parsed.seq.inventoryMovement = parsed.inventoryMovements.length;
    if (parsed.seq.workCategory == null) parsed.seq.workCategory = 0;
    if (parsed.seq.workProject == null) parsed.seq.workProject = 0;
    if (parsed.seq.workItem == null) parsed.seq.workItem = 0;
    if (parsed.seq.pluginAuditLog == null) parsed.seq.pluginAuditLog = parsed.pluginAuditLogs.length;
    for (const [tok, sess] of Object.entries(parsed.sessions)) {
      if (sess && (sess as SessionRec).active_company_id === undefined) {
        (sess as SessionRec).active_company_id = 1;
      }
      parsed.sessions[tok] = sess as SessionRec;
    }
    memoryStore = parsed;
    // Migrate legacy keys onto the canonical KEY.
    save(parsed);
    return parsed;
  } catch {
    const s = seed();
    save(s);
    return s;
  }
}

function save(s: Store) {
  memoryStore = s;
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(KEY, JSON.stringify(s));
  }
}

function localPluginSecretKey(companyId: number, pluginKey: PluginKey): string {
  return `hexa-crm-plugin-secret:${companyId}:${pluginKey}`;
}

function setLocalPluginSecret(companyId: number, pluginKey: PluginKey, secret: string | null) {
  if (typeof sessionStorage === "undefined") return;
  const key = localPluginSecretKey(companyId, pluginKey);
  if (secret) sessionStorage.setItem(key, secret);
  else sessionStorage.removeItem(key);
}

function getLocalPluginSecret(companyId: number, pluginKey: PluginKey): string {
  if (typeof sessionStorage === "undefined") return "";
  return sessionStorage.getItem(localPluginSecretKey(companyId, pluginKey)) ?? "";
}

/** Test helper: wipe store. */
export function __resetBrowserStoreForTests() {
  memoryStore = null;
  if (typeof localStorage !== "undefined") {
    localStorage.removeItem(KEY);
    for (const legacy of LEGACY_STORE_KEYS) {
      localStorage.removeItem(legacy);
    }
  }
}

/** Test helper: current localStorage product key (for rename/compat tests). */
export function __browserStoreKeyForTests() {
  return KEY;
}

/** Test helper: legacy product keys still readable once. */
export function __legacyBrowserStoreKeysForTests() {
  return [...LEGACY_STORE_KEYS];
}

/** Test helper: backdate temp password issuance for a username. */
export function __forceExpireTempForTests(username: string, ageMs: number) {
  const s = load();
  const u = s.users.find((x) => x.username === username.toLowerCase());
  if (!u) throw new Error(`user ${username} not found`);
  u.must_change_password = true;
  u.temp_password_issued_at = new Date(Date.now() - ageMs).toISOString();
  save(s);
}

async function ensureUsers(s: Store): Promise<Store> {
  if (s.users.length === 0) {
    const users = await defaultUsers(now());
    s.users = users;
    s.seq.user = 2;
    save(s);
  }
  return ensureCompanies(s);
}

function ensureCompanies(s: Store): Store {
  const t = now();
  if (!s.companies?.length) {
    s.companies = seedCompanies(t);
    s.seq.company = 2;
  }
  if (!s.company_members?.length && s.users.length >= 2) {
    s.company_members = seedCompanyMembers({
      adminId: s.users[0].id,
      cajeroId: s.users[1]?.id ?? s.users[0].id,
    });
  } else if (!s.company_members) {
    s.company_members = [];
  }
  // Backfill company_id on legacy rows
  for (const p of s.products) {
    if (p.company_id == null) p.company_id = 1;
  }
  for (const c of s.customers) {
    if (c.company_id == null) c.company_id = 1;
  }
  for (const sale of s.sales) {
    if (sale.company_id == null) sale.company_id = 1;
  }
  for (const m of s.cash) {
    if (m.company_id == null) m.company_id = 1;
  }
  save(s);
  return ensureInventory(s);
}

function ensureInventory(s: Store): Store {
  const t = now();
  if (!s.warehouses) s.warehouses = [];
  if (!s.stockLocations) s.stockLocations = [];
  if (!s.stockBalances) s.stockBalances = [];
  if (!s.inventoryMovements) s.inventoryMovements = [];
  if (s.seq.warehouse == null) s.seq.warehouse = s.warehouses.length;
  if (s.seq.stockLocation == null) s.seq.stockLocation = s.stockLocations.length;
  if (s.seq.inventoryMovement == null) s.seq.inventoryMovement = s.inventoryMovements.length;

  let changed = false;

  for (const company of s.companies) {
    let defaultWh = s.warehouses.find(
      (w) => w.company_id === company.id && (w.is_default || w.code === "WH-MAIN")
    );
    if (!defaultWh) {
      defaultWh = s.warehouses.find((w) => w.company_id === company.id);
    }
    if (!defaultWh) {
      s.seq.warehouse += 1;
      defaultWh = {
        id: s.seq.warehouse,
        company_id: company.id,
        code: "WH-MAIN",
        name: "Almacén Principal",
        address: null,
        is_default: true,
        active: true,
        created_at: t,
        updated_at: t,
      };
      s.warehouses.push(defaultWh);
      changed = true;
    }

    let defaultLoc = s.stockLocations.find(
      (loc) => loc.company_id === company.id && (loc.code === "LOC-MAIN" || loc.warehouse_id === defaultWh!.id)
    );
    if (!defaultLoc) {
      s.seq.stockLocation += 1;
      defaultLoc = {
        id: s.seq.stockLocation,
        company_id: company.id,
        warehouse_id: defaultWh.id,
        code: "LOC-MAIN",
        name: "Ubicación Principal",
        location_type: "warehouse",
        allow_negative_stock: false,
        active: true,
        created_at: t,
        updated_at: t,
      };
      s.stockLocations.push(defaultLoc);
      changed = true;
    }

    const companyProducts = s.products.filter((p) => (p.company_id ?? 1) === company.id);
    for (const p of companyProducts) {
      const existingBal = s.stockBalances.find(
        (b) => b.company_id === company.id && b.product_id === p.id && b.location_id === defaultLoc!.id
      );
      if (!existingBal && p.stock > 0) {
        s.stockBalances.push({
          company_id: company.id,
          product_id: p.id,
          location_id: defaultLoc.id,
          location_name: defaultLoc.name,
          warehouse_id: defaultWh.id,
          on_hand: p.stock,
          reserved: 0,
          available: p.stock,
          incoming: 0,
          min_stock: p.min_stock ?? 0,
          max_stock: null,
          updated_at: t,
        });

        s.seq.inventoryMovement += 1;
        s.inventoryMovements.push({
          id: s.seq.inventoryMovement,
          company_id: company.id,
          product_id: p.id,
          product_sku: p.sku,
          product_name: p.name,
          movement_type: "in",
          reason: "initial_stock",
          quantity: p.stock,
          from_location_id: null,
          to_location_id: defaultLoc.id,
          from_location_name: null,
          to_location_name: defaultLoc.name,
          unit_cost_cents: p.cost_cents ?? null,
          reference_type: "initial_stock",
          reference_id: null,
          reversed_movement_id: null,
          is_reversal: false,
          notes: "Carga inicial de stock",
          created_by: null,
          created_by_name: "Sistema",
          created_at: t,
        });
        changed = true;
      }
    }
  }

  if (changed) {
    save(s);
  }
  return s;
}

function sessionCompanyId(s: Store, token?: string | null): number {
  auth(s, token);
  const sess = token ? s.sessions[token] : null;
  const user = requireSession(s, token);
  const accessible = companiesForUser(user.id, s.company_members, s.companies);
  const id = pickDefaultCompanyId(accessible, sess?.active_company_id);
  if (id == null) throw new Error("Sin empresa asignada al usuario");
  if (sess && sess.active_company_id !== id) {
    sess.active_company_id = id;
    save(s);
  }
  return id;
}

function publicUser(u: StoredUser): AuthUser {
  return {
    id: u.id,
    username: u.username,
    display_name: u.display_name,
    phone: u.phone ?? "",
    avatar_data_url: u.avatar_data_url ?? "",
    role: u.role,
    active: u.active,
    created_at: u.created_at,
    must_change_password: !!u.must_change_password,
    temp_password_issued_at: u.temp_password_issued_at ?? null,
  };
}

function randomToken(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function requireSession(s: Store, token?: string | null): AuthUser {
  if (!token) throw new Error("Sesión no iniciada");
  const sess = s.sessions[token];
  if (!sess) throw new Error("Sesión inválida o expirada");
  const user = s.users.find((u) => u.id === sess.user_id && u.active);
  if (!user) throw new Error("Usuario no disponible");
  return publicUser(user);
}

function requireAdmin(s: Store, token?: string | null): AuthUser {
  const u = requireSession(s, token);
  if (u.role !== "admin") throw new Error("Se requieren permisos de administrador");
  return u;
}

function requireAdminCategoryManagement(s: Store, token?: string | null): AuthUser {
  const u = requireSession(s, token);
  if (u.role !== "admin" && !u.is_master) {
    throw new Error("Solo los administradores pueden gestionar categorías.");
  }
  return u;
}

function requireAdminProjectManagement(s: Store, token?: string | null): AuthUser {
  const u = requireSession(s, token);
  if (u.role !== "admin" && !u.is_master) {
    throw new Error("Solo los administradores pueden gestionar proyectos.");
  }
  return u;
}
function populateWorkItem(item: WorkItem, s: Store): WorkItem {
  const category =
    item.category_id != null
      ? s.workCategories.find((c) => c.id === item.category_id && c.company_id === item.company_id) ?? null
      : null;
  const parent =
    item.parent_id != null ? s.workItems.find((candidate) => candidate.id === item.parent_id) : null;
  const effectiveAssigneeId = item.assignee_id ?? parent?.assignee_id ?? null;
  return {
    ...item,
    parent_id: item.parent_id ?? null,
    // Empty subtask fields inherit the planning context of their parent. Keep
    // the stored values nullable so changing a parent also updates its children.
    effective_assignee_id: effectiveAssigneeId,
    effective_due_date: item.due_date ?? parent?.due_date ?? null,
    category: category ? { ...category } : null,
    assignee_name: effectiveAssigneeId != null
      ? s.users.find((u) => u.id === effectiveAssigneeId)?.display_name ?? null
      : null,
    assignee_avatar_data_url: effectiveAssigneeId != null
      ? s.users.find((u) => u.id === effectiveAssigneeId)?.avatar_data_url ?? null
      : null,
    parent_title: parent?.title ?? null,
  };
}

function syncWorkItemParent(s: Store, child: WorkItem, timestamp: string) {
  if (child.parent_id == null) return;
  const parent = s.workItems.find(
    (item) => item.id === child.parent_id && item.company_id === child.company_id,
  );
  if (!parent) return;
  const children = s.workItems.filter(
    (item) =>
      item.parent_id === parent.id &&
      item.company_id === parent.company_id &&
      item.status !== "archived",
  );
  if (children.length === 0) return;
  const nextStatus: WorkStatus = children.every((item) => item.status === "done")
    ? "done"
    : children.some((item) => item.status === "blocked")
      ? "blocked"
      : children.some((item) => item.status === "validation")
        ? "validation"
        : children.some((item) => item.status === "in_progress")
          ? "in_progress"
        : children.some((item) => item.status === "planned")
          ? "planned"
          : "inbox";
  if (nextStatus === parent.status) return;
  parent.status = nextStatus;
  parent.completed_at = nextStatus === "done" ? timestamp : null;
  parent.updated_at = timestamp;
}

function auth(s: Store, token?: string | null): AuthUser {
  return requireSession(s, token);
}

function cashBalance(s: Store): number {
  return s.cash.reduce((acc, m) => {
    if (m.kind === "expense") return acc - Math.abs(m.amount_cents);
    return acc + m.amount_cents;
  }, 0);
}

function dayKey(iso: string) {
  return iso.slice(0, 10);
}

function monthKey(iso: string) {
  return iso.slice(0, 7);
}

function pluginAuditLocal(
  s: Store,
  companyId: number,
  userId: number | null,
  pluginKey: PluginKey,
  action: string,
  toolName?: string | null,
  result: PluginLogResult = "ok",
  summary?: string | null,
) {
  if (!s.pluginAuditLogs) s.pluginAuditLogs = [];
  if (s.seq.pluginAuditLog == null) s.seq.pluginAuditLog = s.pluginAuditLogs.length;
  s.seq.pluginAuditLog += 1;
  const cleanSummary = redactSensitive(summary ?? "").slice(0, 255) || null;
  s.pluginAuditLogs.push({
    id: s.seq.pluginAuditLog,
    company_id: companyId,
    user_id: userId,
    plugin_key: pluginKey,
    action,
    tool_name: toolName ?? null,
    result,
    summary: cleanSummary,
    created_at: now(),
  });
  save(s);
}

function tenantPluginLocal(s: Store, companyId: number, key: PluginKey): TenantPlugin {
  const definition = pluginDefinition(key);
  const stored = (s.tenantPlugins || []).find(
    (p) => p.company_id === companyId && p.plugin_key === key,
  );
  const config = sanitizePluginConfig(key, stored?.config ?? definition.defaultConfig);
  const enabled = !!stored?.enabled;
  const secretConfigured = key === "google_drive"
    ? !!stored?.secret_configured && !!getLocalPluginSecret(companyId, key)
    : key === "stripe_mcp"
      ? !!stored?.secret_configured
      : true;
  const logs = (s.pluginAuditLogs || []).filter(
    (l) => l.company_id === companyId && l.plugin_key === key,
  );
  const lastLog = logs.length > 0 ? logs[logs.length - 1] : null;
  const lastCheck = lastLog ? lastLog.created_at : stored?.updated_at ?? null;

  return {
    plugin_key: key,
    name: definition.name,
    description: definition.description,
    category: definition.category,
    capabilities: [...definition.capabilities],
    enabled,
    config,
    secret_configured: secretConfigured,
    status: !enabled ? "inactive" : stored?.last_error ? "error" : secretConfigured ? "ready" : "needs_secret",
    last_error: stored?.last_error ?? null,
    last_check: lastCheck,
    updated_at: stored?.updated_at ?? null,
  };
}

export const browserApi = {
  /** Public: only shop display name for login screen. No secrets. */
  public_meta(): { shop_name: string } {
    const s = load();
    return { shop_name: s.settings.shop_name || "hexa-crm" };
  },

  async login(username: string, password: string): Promise<LoginResult> {
    let s = load();
    s = await ensureUsers(s);
    const user = s.users.find(
      (u) => u.username.toLowerCase() === username.trim().toLowerCase() && u.active
    );
    if (!user) throw new Error("Usuario o contraseña incorrectos");
    const ok = await verifyCredential(password, user.pin_hash);
    if (!ok) throw new Error("Usuario o contraseña incorrectos");

    if (
      shouldRejectExpiredTemp({
        must_change_password: !!user.must_change_password,
        temp_password_issued_at: user.temp_password_issued_at,
      })
    ) {
      throw new Error(
        "La contraseña temporal ha caducado (más de 24 h). Contacta al administrador para que genere una nueva."
      );
    }

    const token = randomToken();
    s = ensureCompanies(s);
    const accessible = companiesForUser(user.id, s.company_members, s.companies);
    const active_company_id = pickDefaultCompanyId(accessible);
    s.sessions[token] = {
      user_id: user.id,
      created_at: now(),
      active_company_id,
    };
    const entries = Object.entries(s.sessions);
    if (entries.length > 20) {
      s.sessions = Object.fromEntries(entries.slice(-20));
    }
    save(s);
    return {
      user: publicUser(user),
      token,
      companies: accessible,
      active_company_id,
    };
  },

  logout(token?: string | null): void {
    if (!token) return;
    const s = load();
    delete s.sessions[token];
    save(s);
  },

  async session_me(token?: string | null): Promise<AuthUser | null> {
    const s = await ensureUsers(load());
    if (!token) return null;
    try {
      return requireSession(s, token);
    } catch {
      return null;
    }
  },

  list_companies(token?: string | null): Company[] {
    const s = load();
    ensureCompanies(s);
    const user = auth(s, token);
    return companiesForUser(user.id, s.company_members, s.companies);
  },

  get_active_company(token?: string | null): Company | null {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return s.companies.find((c) => c.id === cid) ?? null;
  },

  set_active_company(company_id: number, token?: string | null): Company {
    const s = load();
    ensureCompanies(s);
    const user = auth(s, token);
    if (!token || !s.sessions[token]) throw new Error("Sesión no iniciada");
    if (!canAccessCompany(user.id, company_id, s.company_members)) {
      throw new Error("No tienes acceso a esa empresa");
    }
    s.sessions[token].active_company_id = company_id;
    save(s);
    const c = s.companies.find((x) => x.id === company_id);
    if (!c) throw new Error("Empresa no encontrada");
    return c;
  },

  update_company_profile(input: Partial<Pick<Company, "logo_data_url" | "legal_name" | "trade_name" | "nif" | "kind" | "entity_type" | "address" | "postal_code" | "city" | "province" | "country" | "email" | "phone">>, token?: string | null): Company {
    const s = load();
    ensureCompanies(s);
    requireAdmin(s, token);
    const cid = sessionCompanyId(s, token);
    const company = s.companies.find((c) => c.id === cid && c.active);
    if (!company) throw new Error("Empresa no encontrada");
    const logo = input.logo_data_url === undefined ? (company.logo_data_url ?? "") : String(input.logo_data_url ?? "");
    const logoError = validateProjectLogo(logo);
    if (logoError) throw new Error(logoError);
    const legalName = input.legal_name === undefined ? company.legal_name : String(input.legal_name ?? "").trim();
    const tradeName = input.trade_name === undefined ? company.trade_name : String(input.trade_name ?? "").trim();
    if (!legalName || !tradeName) throw new Error("El nombre legal y el nombre comercial son obligatorios");
    const entityType = input.entity_type === undefined ? (company.entity_type ?? "otra") : String(input.entity_type);
    if (!["autonomo", "sl", "sa", "cooperativa", "otra"].includes(entityType)) throw new Error("Tipo de entidad no válido");
    const kind = input.kind === undefined ? company.kind : input.kind;
    if (!["retail_secondhand", "software_studio", "generic"].includes(kind)) throw new Error("Tipo de empresa no válido");
    Object.assign(company, { logo_data_url: logo, legal_name: legalName, trade_name: tradeName, nif: input.nif === undefined ? company.nif : String(input.nif ?? "").trim(), kind, entity_type: entityType, address: input.address === undefined ? (company.address ?? "") : String(input.address ?? "").trim(), postal_code: input.postal_code === undefined ? (company.postal_code ?? "") : String(input.postal_code ?? "").trim(), city: input.city === undefined ? (company.city ?? "") : String(input.city ?? "").trim(), province: input.province === undefined ? (company.province ?? "") : String(input.province ?? "").trim(), country: input.country === undefined ? (company.country ?? "España") : String(input.country ?? "España").trim(), email: input.email === undefined ? (company.email ?? "") : String(input.email ?? "").trim(), phone: input.phone === undefined ? (company.phone ?? "") : String(input.phone ?? "").trim() });
    save(s);
    return company;
  },

  create_company(input: CompanyInput, token?: string | null): Company {
    const s = load();
    ensureCompanies(s);
    const user = requireAdmin(s, token);
    const legalName = String(input.legal_name ?? "").trim();
    const tradeName = String(input.trade_name ?? legalName).trim();
    if (!legalName || !tradeName) throw new Error("El nombre legal y el nombre comercial son obligatorios");
    const entityType = String(input.entity_type ?? "otra");
    if (!["autonomo", "sl", "sa", "cooperativa", "otra"].includes(entityType)) throw new Error("Tipo de entidad no válido");
    const kind = input.kind ?? "generic";
    if (!["retail_secondhand", "software_studio", "generic"].includes(kind)) throw new Error("Tipo de negocio no válido");
    const logo = String(input.logo_data_url ?? "");
    const logoError = validateProjectLogo(logo);
    if (logoError) throw new Error(logoError);
    const baseCode = String(input.code ?? tradeName)
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 12) || `EMPRESA-${s.seq.company + 1}`;
    let code = baseCode;
    let suffix = 2;
    while (s.companies.some((company) => company.code === code)) code = `${baseCode.slice(0, Math.max(1, 12 - String(suffix).length - 1))}-${suffix++}`;
    const company: Company = {
      id: ++s.seq.company,
      code,
      legal_name: legalName,
      trade_name: tradeName,
      nif: String(input.nif ?? "").trim(),
      kind,
      entity_type: entityType as Company["entity_type"],
      address: String(input.address ?? "").trim(),
      postal_code: String(input.postal_code ?? "").trim(),
      city: String(input.city ?? "").trim(),
      province: String(input.province ?? "").trim(),
      country: String(input.country ?? "España").trim() || "España",
      email: String(input.email ?? "").trim(),
      phone: String(input.phone ?? "").trim(),
      logo_data_url: logo,
      active: true,
      created_at: now(),
    };
    s.companies.push(company);
    s.company_members.push({ company_id: company.id, user_id: user.id, role: "admin" });
    save(s);
    return company;
  },

  billing_by_company(token?: string | null) {
    const s = load();
    ensureCompanies(s);
    auth(s, token);
    return billingByCompany(s.sales, s.companies);
  },

  group_financial_summary(token?: string | null) {
    const s = load();
    const user = auth(s, token);
    const visible = companiesForUser(user.id, s.company_members, s.companies);
    return visible.map((company) => {
      const invoices = s.invoices.filter((invoice) => invoice.company_id === company.id && invoice.status === "issued");
      const expenses = s.expenses.filter((expense) => expense.company_id === company.id && ["review", "approved", "paid"].includes(expense.status));
      const expensePayments = s.expensePayments.filter((payment) => payment.company_id === company.id);
      const cash = s.cash.filter((movement) => movement.company_id === company.id);
      const issuedTotal = invoices.reduce((sum, invoice) => sum + invoice.total_cents, 0);
      const issuedPaid = invoices.reduce((sum, invoice) => sum + invoice.paid_cents, 0);
      return { company_id: company.id, code: company.code, trade_name: company.trade_name, issued_total_cents: issuedTotal, issued_paid_cents: issuedPaid, issued_pending_cents: Math.max(0, issuedTotal - issuedPaid), received_total_cents: expenses.reduce((sum, expense) => sum + expense.total_cents, 0), received_paid_cents: expensePayments.reduce((sum, payment) => sum + payment.amount_cents, 0), cash_income_cents: cash.filter((movement) => movement.kind === "income").reduce((sum, movement) => sum + movement.amount_cents, 0), grant_income_cents: cash.filter((movement) => movement.kind === "income" && movement.category === "subvencion_cobrada").reduce((sum, movement) => sum + movement.amount_cents, 0), financing_income_cents: cash.filter((movement) => movement.kind === "income" && ["inversion_recibida","prestamo_recibido"].includes(movement.category)).reduce((sum, movement) => sum + movement.amount_cents, 0), investment_income_cents: cash.filter((movement) => movement.kind === "income" && movement.category === "inversion_recibida").reduce((sum, movement) => sum + movement.amount_cents, 0), loan_income_cents: cash.filter((movement) => movement.kind === "income" && movement.category === "prestamo_recibido").reduce((sum, movement) => sum + movement.amount_cents, 0), cash_expense_cents: cash.filter((movement) => movement.kind === "expense").reduce((sum, movement) => sum + movement.amount_cents, 0) };
    });
  },

  async list_users(token?: string | null): Promise<AuthUser[]> {
    const s = await ensureUsers(load());
    requireAdmin(s, token);
    return s.users
      .map(publicUser)
      .sort((a, b) => a.username.localeCompare(b.username, "es"));
  },

  async upsert_user(input: UserInput, token?: string | null): Promise<CreateUserResult> {
    const s = await ensureUsers(load());
    requireAdmin(s, token);

    const role: UserRole = input.role === "cliente" ? "cliente" : input.role === "cajero" ? "cajero" : "admin";
    const username = input.username.trim().toLowerCase();
    if (!username) throw new Error("Usuario obligatorio");
    const avatarError = validateUserAvatar(input.avatar_data_url);
    if (avatarError) throw new Error(avatarError);

    if (input.id) {
      const i = s.users.findIndex((u) => u.id === input.id);
      if (i < 0) throw new Error("Usuario no encontrado");
      if (s.users[i].role === "admin" && role !== "admin") {
        const admins = s.users.filter((u) => u.role === "admin" && u.active && u.id !== input.id);
        if (admins.length === 0) throw new Error("Debe quedar al menos un administrador");
      }
      if (input.active === false && s.users[i].role === "admin") {
        const admins = s.users.filter((u) => u.role === "admin" && u.active && u.id !== input.id);
        if (admins.length === 0) throw new Error("No puedes desactivar el último administrador");
      }
      s.users[i] = {
        ...s.users[i],
        username,
        display_name: input.display_name.trim() || username,
        phone: input.phone?.trim() ?? s.users[i].phone ?? "",
        avatar_data_url: input.avatar_data_url ?? s.users[i].avatar_data_url ?? "",
        role,
        active: input.active ?? s.users[i].active,
      };
      if (input.pin) {
        // admin reset: issue new 14-char temp if value is the sentinel, else set permanent
        if (input.pin === "__regen_temp__") {
          const temporary_password = generateTempPassword();
          const fields = issueTempCredentialFields();
          s.users[i].pin_hash = await hashCredential(temporary_password);
          s.users[i].must_change_password = fields.must_change_password;
          s.users[i].temp_password_issued_at = fields.temp_password_issued_at;
          save(s);
          return { user: publicUser(s.users[i]), temporary_password };
        }
        const pinOk = !validatePin(input.pin);
        const pwOk = !validatePermanentPassword(input.pin);
        if (!pinOk && !pwOk) {
          throw new Error(validatePermanentPassword(input.pin) || "Credencial no válida");
        }
        s.users[i].pin_hash = await hashCredential(input.pin);
        const cleared = clearTempCredentialFields();
        s.users[i].must_change_password = cleared.must_change_password;
        s.users[i].temp_password_issued_at = cleared.temp_password_issued_at;
      }
      save(s);
      return { user: publicUser(s.users[i]) };
    }

    if (s.users.some((u) => u.username === username)) {
      throw new Error("Ese nombre de usuario ya existe");
    }

    const temporary_password = generateTempPassword();
    const fields = issueTempCredentialFields();
    s.seq.user += 1;
    const u: StoredUser = {
      id: s.seq.user,
      username,
      display_name: input.display_name.trim() || username,
      phone: input.phone?.trim() ?? "",
      avatar_data_url: input.avatar_data_url ?? "",
      role,
      active: input.active ?? true,
      created_at: now(),
      pin_hash: await hashCredential(temporary_password),
      must_change_password: fields.must_change_password,
      temp_password_issued_at: fields.temp_password_issued_at,
    };
    s.users.push(u);
    // New users join SHOP; admins also join DEV when present
    ensureCompanies(s);
    s.company_members.push({ company_id: 1, user_id: u.id, role });
    if (role === "admin" && s.companies.some((c) => c.id === 2)) {
      s.company_members.push({ company_id: 2, user_id: u.id, role: "admin" });
    }
    save(s);
    return { user: publicUser(u), temporary_password };
  },

  async change_own_pin(currentPin: string, newPin: string, token?: string | null): Promise<void> {
    const s = await ensureUsers(load());
    const me = requireSession(s, token);
    const stored = s.users.find((u) => u.id === me.id)!;
    if (!(await verifyCredential(currentPin, stored.pin_hash))) {
      throw new Error("Contraseña actual incorrecta");
    }
    // Permanent: allow PIN (seed users) or longer password
    const pinErr = validatePin(newPin);
    const pwErr = validatePermanentPassword(newPin);
    if (pinErr && pwErr) throw new Error(pwErr);
    stored.pin_hash = await hashCredential(newPin);
    const cleared = clearTempCredentialFields();
    stored.must_change_password = cleared.must_change_password;
    stored.temp_password_issued_at = cleared.temp_password_issued_at;
    save(s);
  },

  /** Forced first-login change: current is the temporary password. */
  async complete_forced_password_change(
    currentPassword: string,
    newPassword: string,
    token?: string | null
  ): Promise<AuthUser> {
    const s = await ensureUsers(load());
    const me = requireSession(s, token);
    const stored = s.users.find((u) => u.id === me.id)!;
    if (!stored.must_change_password) {
      throw new Error("No hay cambio de contraseña pendiente");
    }
    if (
      shouldRejectExpiredTemp({
        must_change_password: true,
        temp_password_issued_at: stored.temp_password_issued_at,
      })
    ) {
      throw new Error("La contraseña temporal ha caducado. Contacta al administrador.");
    }
    if (!(await verifyCredential(currentPassword, stored.pin_hash))) {
      throw new Error("Contraseña temporal incorrecta");
    }
    const err = validatePermanentPassword(newPassword);
    if (err) throw new Error(err);
    if (newPassword.trim() === currentPassword.trim()) {
      throw new Error("La nueva contraseña debe ser distinta a la temporal");
    }
    stored.pin_hash = await hashCredential(newPassword);
    const cleared = clearTempCredentialFields();
    stored.must_change_password = cleared.must_change_password;
    stored.temp_password_issued_at = cleared.temp_password_issued_at;
    save(s);
    return publicUser(stored);
  },

  list_products(activeOnly = true, token?: string | null): Product[] {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return filterByCompanyId(s.products, cid)
      .filter((p) => {
        if (!activeOnly) return true;
        const pub = p.publication_status ?? "published";
        const pol = p.sales_policy ?? "own_stock";
        const sup = p.supply_status ?? "not_applicable";
        return p.active && pub === "published" && pol !== "not_sellable" && !["ordered", "in_transit", "negotiating", "quality_hold"].includes(sup);
      })
      .sort((a, b) => a.name.localeCompare(b.name, "es"));
  },

  upsert_product(input: ProductInput, token?: string | null): Product {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const t = now();
    const vat = input.vat_rate;
    if (!isVatRate(vat)) throw new Error("Tipo de IVA no válido");

    if (input.id) {
      const i = s.products.findIndex((p) => p.id === input.id && (p.company_id ?? 1) === cid);
      if (i < 0) throw new Error("Producto no encontrado");
      const prev = s.products[i];

      const pubStatus = input.publication_status ?? prev.publication_status ?? "published";
      const salesPolicy = input.sales_policy ?? prev.sales_policy ?? "own_stock";
      const sourceStatus = input.supplier_source_status ?? prev.supplier_source_status ?? (salesPolicy === "dropship" ? "negotiating" : "not_applicable");
      const supplyStatus = input.supply_status ?? prev.supply_status ?? "not_applicable";
      const lastVerified = input.supplier_last_verified_at !== undefined ? input.supplier_last_verified_at : (prev.supplier_last_verified_at ?? null);
      const eta = input.availability_eta !== undefined ? input.availability_eta : (prev.availability_eta ?? null);
      const stock = input.stock ?? prev.stock ?? 0;

      const invariantCheck = validateProductPublicationInvariants(pubStatus, salesPolicy, sourceStatus, lastVerified, eta, stock, supplyStatus);
      if (!invariantCheck.valid) {
        throw new Error(invariantCheck.error);
      }

      s.products[i] = {
        ...prev,
        company_id: prev.company_id ?? cid,
        sku: input.sku,
        name: input.name,
        description: input.description ?? "",
        category: input.category ?? prev.category ?? "",
        stock: input.stock ?? prev.stock,
        min_stock: input.min_stock ?? prev.min_stock,
        cost_cents: input.cost_cents,
        price_cents: input.price_cents,
        vat_rate: vat,
        supplier_name: input.supplier_name ?? prev.supplier_name ?? "",
        supplier_contact: input.supplier_contact ?? prev.supplier_contact ?? "",
        supplier_email: input.supplier_email ?? prev.supplier_email ?? "",
        supplier_phone: input.supplier_phone ?? prev.supplier_phone ?? "",
        fulfillment_mode: input.fulfillment_mode ?? prev.fulfillment_mode ?? "own_stock",
        stock_location: input.stock_location ?? prev.stock_location ?? "Almacén principal",
        condition_code: input.condition_code ?? prev.condition_code ?? "used",
        publication_status: pubStatus,
        sales_policy: salesPolicy,
        supplier_source_status: sourceStatus,
        supply_status: supplyStatus,
        supplier_last_verified_at: lastVerified,
        availability_eta: eta,
        active: input.active ?? prev.active,
        updated_at: t,
      };
      save(s);
      return s.products[i];
    }

    const defaults = resolveDefaultsForNewProduct(input);
    const pubStatus = defaults.publication_status;
    const salesPolicy = defaults.sales_policy;
    const sourceStatus = defaults.supplier_source_status;
    const supplyStatus = defaults.supply_status;
    const lastVerified = defaults.supplier_last_verified_at;
    const eta = defaults.availability_eta;
    const stock = input.stock ?? 0;

    const invariantCheck = validateProductPublicationInvariants(pubStatus, salesPolicy, sourceStatus, lastVerified, eta, stock, supplyStatus);
    if (!invariantCheck.valid) {
      throw new Error(invariantCheck.error);
    }

    s.seq.product += 1;
    const p: Product = {
      id: s.seq.product,
      company_id: cid,
      sku: input.sku,
      name: input.name,
      description: input.description ?? "",
      category: input.category ?? "",
      stock,
      min_stock: input.min_stock ?? 0,
      cost_cents: input.cost_cents,
      price_cents: input.price_cents,
      vat_rate: vat,
      supplier_name: input.supplier_name ?? "",
      supplier_contact: input.supplier_contact ?? "",
      supplier_email: input.supplier_email ?? "",
      supplier_phone: input.supplier_phone ?? "",
      fulfillment_mode: input.fulfillment_mode ?? "own_stock",
      stock_location: input.stock_location ?? "Almacén principal",
      condition_code: input.condition_code ?? "used",
      publication_status: pubStatus,
      sales_policy: salesPolicy,
      supplier_source_status: sourceStatus,
      supply_status: supplyStatus,
      supplier_last_verified_at: lastVerified,
      availability_eta: eta,
      active: input.active ?? true,
      created_at: t,
      updated_at: t,
    };
    s.products.push(p);
    save(s);
    return p;
  },

  adjust_stock(productId: number, delta: number, reason: string, token?: string | null): Product {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    const p = s.products.find((x) => x.id === productId && (x.company_id ?? 1) === cid);
    if (!p) throw new Error("Producto no encontrado");

    const defaultLoc = s.stockLocations.find((l) => l.company_id === cid && (l.code === "LOC-MAIN" || l.active));
    if (delta > 0 && defaultLoc) {
      this.create_inventory_movement(
        {
          product_id: productId,
          movement_type: "in",
          reason: reason || "audit_adjustment",
          quantity: delta,
          to_location_id: defaultLoc.id,
        },
        token
      );
      return s.products.find((x) => x.id === productId && (x.company_id ?? 1) === cid) || p;
    } else if (delta < 0 && defaultLoc) {
      this.create_inventory_movement(
        {
          product_id: productId,
          movement_type: "out",
          reason: reason || "audit_adjustment",
          quantity: Math.abs(delta),
          from_location_id: defaultLoc.id,
          allow_negative_stock: true,
        },
        token
      );
      return s.products.find((x) => x.id === productId && (x.company_id ?? 1) === cid) || p;
    }

    p.stock += delta;
    p.updated_at = now();
    s.seq.stock += 1;
    s.stockMovements.push({
      id: s.seq.stock,
      product_id: productId,
      delta,
      reason,
      created_at: now(),
    });
    save(s);
    return p;
  },

  list_warehouses(token?: string | null): Warehouse[] {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    return s.warehouses.filter((w) => w.company_id === cid && w.active !== false);
  },

  list_stock_locations(warehouse_id?: number | null, token?: string | null): StockLocation[] {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    return s.stockLocations.filter((loc) => {
      if (loc.company_id !== cid) return false;
      if (loc.active === false) return false;
      if (warehouse_id != null && loc.warehouse_id !== warehouse_id) return false;
      return true;
    });
  },

  list_stock_balances(
    filters?: {
      product_id?: number;
      location_id?: number;
      warehouse_id?: number;
      low_stock_only?: boolean;
    },
    token?: string | null
  ): StockBalance[] {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    return s.stockBalances
      .filter((b) => {
        if (b.company_id !== cid) return false;
        if (filters?.product_id != null && b.product_id !== filters.product_id) return false;
        if (filters?.location_id != null && b.location_id !== filters.location_id) return false;
        if (filters?.warehouse_id != null && b.warehouse_id !== filters.warehouse_id) return false;
        if (filters?.low_stock_only && b.on_hand > (b.min_stock ?? 0)) return false;
        return true;
      })
      .map((b) => {
        const loc = s.stockLocations.find((l) => l.id === b.location_id);
        return {
          ...b,
          location_name: b.location_name || loc?.name || "Ubicación",
          warehouse_id: b.warehouse_id || loc?.warehouse_id || null,
        };
      });
  },

  list_inventory_movements(
    filters?: {
      product_id?: number;
      location_id?: number;
      movement_type?: string;
      reason?: string;
      from_date?: string;
      to_date?: string;
      limit?: number;
    },
    token?: string | null
  ): InventoryMovement[] {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    let res = s.inventoryMovements.filter((m) => {
      if (m.company_id !== cid) return false;
      if (filters?.product_id != null && m.product_id !== filters.product_id) return false;
      if (
        filters?.location_id != null &&
        m.from_location_id !== filters.location_id &&
        m.to_location_id !== filters.location_id
      ) {
        return false;
      }
      if (filters?.movement_type && m.movement_type !== filters.movement_type) return false;
      if (filters?.reason && m.reason !== filters.reason) return false;
      if (filters?.from_date && m.created_at < filters.from_date) return false;
      if (filters?.to_date && m.created_at > filters.to_date) return false;
      return true;
    });

    res.sort((a, b) => b.id - a.id);
    if (filters?.limit != null && filters.limit > 0) {
      res = res.slice(0, filters.limit);
    }
    return res;
  },

  create_inventory_movement(
    input: CreateInventoryMovementInput,
    token?: string | null
  ): InventoryMovement {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);
    let user: AuthUser | null = null;
    try {
      user = token ? requireSession(s, token) : null;
    } catch {
      user = null;
    }

    if (input.idempotency_key) {
      const existing = s.inventoryMovements.find(
        (m) => m.company_id === cid && m.idempotency_key === input.idempotency_key
      );
      if (existing) {
        return existing;
      }
    }

    if (!Number.isFinite(input.quantity) || input.quantity <= 0) {
      throw new Error("La cantidad debe ser mayor que cero");
    }

    const p = s.products.find((pr) => pr.id === input.product_id && (pr.company_id ?? 1) === cid);
    if (!p) {
      throw new Error("Producto no encontrado");
    }

    const fromLoc = input.from_location_id
      ? s.stockLocations.find((l) => l.id === input.from_location_id && l.company_id === cid)
      : null;
    const toLoc = input.to_location_id
      ? s.stockLocations.find((l) => l.id === input.to_location_id && l.company_id === cid)
      : null;

    if (input.movement_type === "in" && !toLoc) {
      throw new Error("Ubicación de destino requerida para entradas");
    }
    if (input.movement_type === "out" && !fromLoc) {
      throw new Error("Ubicación de origen requerida para salidas");
    }
    if (input.movement_type === "transfer") {
      if (!fromLoc || !toLoc) {
        throw new Error("Ubicación de origen y destino requeridas para traspasos");
      }
      if (fromLoc.id === toLoc.id) {
        throw new Error("La ubicación de origen y destino no pueden ser iguales");
      }
    }

    if (fromLoc) {
      const allowNegative = input.allow_negative_stock || fromLoc.allow_negative_stock || false;
      const fromBal = s.stockBalances.find(
        (b) => b.company_id === cid && b.product_id === p.id && b.location_id === fromLoc.id
      );
      const currentOnHand = fromBal ? fromBal.on_hand : 0;
      if (!allowNegative && currentOnHand < input.quantity) {
        throw new Error("Stock insuficiente en la ubicación de origen");
      }
    }

    const createdAt = now();

    if (fromLoc) {
      let fromBal = s.stockBalances.find(
        (b) => b.company_id === cid && b.product_id === p.id && b.location_id === fromLoc.id
      );
      if (!fromBal) {
        fromBal = {
          company_id: cid,
          product_id: p.id,
          location_id: fromLoc.id,
          location_name: fromLoc.name,
          warehouse_id: fromLoc.warehouse_id,
          on_hand: 0,
          reserved: 0,
          available: 0,
          incoming: 0,
          min_stock: p.min_stock ?? 0,
          max_stock: null,
          updated_at: createdAt,
        };
        s.stockBalances.push(fromBal);
      }
      fromBal.on_hand -= input.quantity;
      fromBal.available = fromBal.on_hand - fromBal.reserved;
      fromBal.updated_at = createdAt;
    }

    if (toLoc) {
      let toBal = s.stockBalances.find(
        (b) => b.company_id === cid && b.product_id === p.id && b.location_id === toLoc.id
      );
      if (!toBal) {
        toBal = {
          company_id: cid,
          product_id: p.id,
          location_id: toLoc.id,
          location_name: toLoc.name,
          warehouse_id: toLoc.warehouse_id,
          on_hand: 0,
          reserved: 0,
          available: 0,
          incoming: 0,
          min_stock: p.min_stock ?? 0,
          max_stock: null,
          updated_at: createdAt,
        };
        s.stockBalances.push(toBal);
      }
      toBal.on_hand += input.quantity;
      toBal.available = toBal.on_hand - toBal.reserved;
      toBal.updated_at = createdAt;
    }

    if (toLoc && !fromLoc) {
      p.stock += input.quantity;
    } else if (fromLoc && !toLoc) {
      p.stock -= input.quantity;
    }
    p.updated_at = createdAt;

    s.seq.inventoryMovement += 1;
    const mov: InventoryMovement = {
      id: s.seq.inventoryMovement,
      company_id: cid,
      product_id: p.id,
      product_sku: p.sku,
      product_name: p.name,
      movement_type: input.movement_type,
      reason: input.reason,
      quantity: input.quantity,
      from_location_id: fromLoc ? fromLoc.id : null,
      to_location_id: toLoc ? toLoc.id : null,
      from_location_name: fromLoc ? fromLoc.name : null,
      to_location_name: toLoc ? toLoc.name : null,
      unit_cost_cents: input.unit_cost_cents ?? p.cost_cents ?? null,
      reference_type: input.reference_type ?? null,
      reference_id: input.reference_id != null ? String(input.reference_id) : null,
      reversed_movement_id: input.reversed_movement_id ?? null,
      is_reversal: input.reversed_movement_id != null,
      idempotency_key: input.idempotency_key ?? null,
      notes: input.notes ?? null,
      created_by: user ? user.id : null,
      created_by_name: user ? user.display_name : "Sistema",
      created_at: createdAt,
    };
    s.inventoryMovements.push(mov);

    s.seq.stock += 1;
    s.stockMovements.push({
      id: s.seq.stock,
      product_id: p.id,
      delta: (toLoc ? input.quantity : 0) - (fromLoc ? input.quantity : 0),
      reason: input.reason,
      created_at: createdAt,
    });

    save(s);
    return mov;
  },

  reverse_inventory_movement(
    movement_id: number,
    reason?: string,
    token?: string | null
  ): InventoryMovement {
    const s = load();
    ensureCompanies(s);
    ensureInventory(s);
    const cid = sessionCompanyId(s, token);

    const orig = s.inventoryMovements.find((m) => m.id === movement_id && m.company_id === cid);
    if (!orig) {
      throw new Error("Movimiento no encontrado");
    }
    if (orig.is_reversal) {
      throw new Error("No se puede anular una anulación");
    }
    const existingReversal = s.inventoryMovements.find(
      (m) => m.company_id === cid && m.reversed_movement_id === orig.id
    );
    if (existingReversal) {
      throw new Error("El movimiento ya ha sido anulado");
    }

    const reversalInput: CreateInventoryMovementInput = {
      company_id: cid,
      product_id: orig.product_id,
      movement_type: "reversal",
      reason: reason || "movement_reversal",
      quantity: orig.quantity,
      from_location_id: orig.to_location_id ?? null,
      to_location_id: orig.from_location_id ?? null,
      unit_cost_cents: orig.unit_cost_cents,
      reference_type: "movement_reversal",
      reference_id: orig.id,
      reversed_movement_id: orig.id,
      notes: `Reversión del movimiento #${orig.id}${reason ? `: ${reason}` : ""}`,
      allow_negative_stock: true,
    };

    return this.create_inventory_movement(reversalInput, token);
  },

  list_customers(token?: string | null, companyId?: number | null): Customer[] {
    const s = load();
    ensureCompanies(s);
    const cid = companyId == null ? sessionCompanyId(s, token) : companyId;
    if (companyId != null) {
      const user = auth(s, token);
      if (!canAccessCompany(user.id, companyId, s.company_members)) {
        throw new Error("No tienes acceso a esa empresa");
      }
    }
    return filterByCompanyId(s.customers, cid).sort((a, b) =>
      a.name.localeCompare(b.name, "es"),
    );
  },

  upsert_customer(input: CustomerInput, token?: string | null): Customer {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    if (input.id) {
      const i = s.customers.findIndex((c) => c.id === input.id && (c.company_id ?? 1) === cid);
      if (i < 0) throw new Error("Cliente no encontrado");
      s.customers[i] = {
        ...s.customers[i],
        company_id: s.customers[i].company_id ?? cid,
        name: input.name,
        email: input.email ?? "",
        phone: input.phone ?? "",
        nif: input.nif ?? "",
        notes: input.notes ?? "",
      };
      save(s);
      return s.customers[i];
    }
    s.seq.customer += 1;
    const c: Customer = {
      id: s.seq.customer,
      company_id: cid,
      name: input.name,
      email: input.email ?? "",
      phone: input.phone ?? "",
      nif: input.nif ?? "",
      notes: input.notes ?? "",
      created_at: now(),
    };
    s.customers.push(c);
    save(s);
    return c;
  },

  create_sale(lines: SaleLineInput[], customerId?: number | null, notes?: string, token?: string | null): Sale {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    if (!lines.length) throw new Error("La venta no tiene líneas");

    let subtotal = 0;
    let vat = 0;
    let total = 0;
    const built: NonNullable<Sale["lines"]> = [];

    for (const line of lines) {
      const product = s.products.find(
        (p) => p.id === line.product_id && (p.company_id ?? 1) === cid,
      );
      if (!product || !product.active) throw new Error("Producto no válido");

      const pubStatus = product.publication_status ?? "published";
      const salesPolicy = product.sales_policy ?? "own_stock";
      const supplyStatus = product.supply_status ?? "not_applicable";

      if (["ordered", "in_transit", "negotiating", "quality_hold"].includes(supplyStatus)) {
        throw new Error(`El producto '${product.name}' está en estado de abastecimiento '${supplyStatus}' y no admite venta`);
      }

      if (pubStatus !== "published" || salesPolicy === "not_sellable") {
        throw new Error(`El producto '${product.name}' no está publicado o no es vendible`);
      }
      if (salesPolicy === "dropship" || salesPolicy === "preorder" || salesPolicy === "make_to_order") {
        throw new Error(`La modalidad '${salesPolicy}' para '${product.name}' no admite cobro directo en TPV local en esta versión`);
      }

      if (product.stock < line.qty) {
        throw new Error(`Stock insuficiente de ${product.name}`);
      }
      const unit = line.unit_price_cents ?? product.price_cents;
      const discount = line.discount_cents ?? 0;
      const lineTotal = Math.max(0, unit * line.qty - discount);
      const rate = product.vat_rate as VatRate;
      const split = splitInclusive(lineTotal, rate);
      subtotal += split.baseCents;
      vat += split.vatCents;
      total += lineTotal;
      built.push({
        id: 0,
        sale_id: 0,
        product_id: product.id,
        product_name: product.name,
        qty: line.qty,
        returned_qty: 0,
        unit_price_cents: unit,
        vat_rate: rate,
        line_base_cents: split.baseCents,
        line_vat_cents: split.vatCents,
        line_total_cents: lineTotal,
      });
    }

    s.seq.sale += 1;
    const saleId = s.seq.sale;
    const number = `T-${String(saleId).padStart(5, "0")}`;
    const soldAt = now();
    const sale: Sale = {
      id: saleId,
      company_id: cid,
      customer_id: customerId ?? null,
      customer_name: customerId
        ? s.customers.find((c) => c.id === customerId)?.name ?? null
        : null,
      number,
      sold_at: soldAt,
      subtotal_cents: subtotal,
      vat_cents: vat,
      total_cents: total,
      refunded_cents: 0,
      notes: notes ?? "",
      status: "completed",
    };
    s.sales.push(sale);

    for (const bl of built) {
      s.seq.line += 1;
      bl.id = s.seq.line;
      bl.sale_id = saleId;
      s.saleLines.push(bl);
      const p = s.products.find((x) => x.id === bl.product_id)!;
      p.stock -= bl.qty;
      p.updated_at = soldAt;
      s.seq.stock += 1;
      s.stockMovements.push({
        id: s.seq.stock,
        product_id: bl.product_id,
        delta: -bl.qty,
        reason: `Venta ${number}`,
        created_at: soldAt,
      });
    }

    s.seq.cash += 1;
    s.cash.push({
      id: s.seq.cash,
      company_id: cid,
      kind: "income",
      amount_cents: total,
      category: "ventas",
      description: `Venta ${number}`,
      sale_id: saleId,
      occurred_at: soldAt,
    });

    save(s);
    return { ...sale, lines: built };
  },

  list_sales(token?: string | null): Sale[] {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return filterByCompanyId(s.sales, cid).sort((a, b) =>
      b.sold_at.localeCompare(a.sold_at),
    );
  },

  get_sale(id: number, token?: string | null): Sale {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const sale = s.sales.find((x) => x.id === id && (x.company_id ?? 1) === cid);
    if (!sale) throw new Error("Venta no encontrada");
    const lines = s.saleLines.filter((l) => l.sale_id === id);
    return { ...sale, lines };
  },

  cancel_sale(id: number, token?: string | null): Sale {
    // Full void = return every remaining unit (works after partial returns).
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const sale = s.sales.find((x) => x.id === id && (x.company_id ?? 1) === cid);
    if (!sale) throw new Error("Venta no encontrada");
    if (sale.status === "cancelled") throw new Error("La venta ya está anulada");
    const lines = s.saleLines.filter((l) => l.sale_id === id);
    const requests: ReturnLineRequest[] = lines
      .map((l) => ({
        line_id: l.id,
        qty: Math.max(0, l.qty - (l.returned_qty ?? 0)),
      }))
      .filter((r) => r.qty > 0);
    if (!requests.length) throw new Error("La venta ya está anulada");
    // Full void = return all remaining units (same cash/stock path as partial).
    // planCancelSale remains the pure-rules reference for tests; application is unified here.
    if (sale.status === "completed" && !(sale.refunded_cents ?? 0)) {
      planCancelSale(
        {
          id: sale.id,
          number: sale.number,
          status: sale.status,
          total_cents: sale.total_cents,
        },
        lines.map((l) => ({ product_id: l.product_id, qty: l.qty })),
      );
    }
    return this.return_sale_lines(id, requests, token);
  },

  return_sale_lines(
    id: number,
    requests: ReturnLineRequest[],
    token?: string | null,
  ): Sale {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const sale = s.sales.find((x) => x.id === id && (x.company_id ?? 1) === cid);
    if (!sale) throw new Error("Venta no encontrada");
    const lines = s.saleLines.filter((l) => l.sale_id === id);
    const plan = planPartialReturn(
      {
        id: sale.id,
        number: sale.number,
        status: sale.status,
        total_cents: sale.total_cents,
        refunded_cents: sale.refunded_cents ?? 0,
      },
      lines.map((l) => ({
        id: l.id,
        product_id: l.product_id,
        qty: l.qty,
        returned_qty: l.returned_qty ?? 0,
        line_total_cents: l.line_total_cents,
        line_base_cents: l.line_base_cents,
        line_vat_cents: l.line_vat_cents,
      })),
      requests,
    );

    const t = now();
    sale.status = plan.new_status;
    sale.refunded_cents = plan.new_refunded_cents;

    for (const pl of plan.lines) {
      const line = lines.find((l) => l.id === pl.line_id);
      if (line) line.returned_qty = pl.new_returned_qty;
    }

    for (const r of plan.stock_restores) {
      const p = s.products.find((x) => x.id === r.product_id);
      if (!p) continue;
      p.stock += r.qty;
      p.updated_at = t;
      s.seq.stock += 1;
      s.stockMovements.push({
        id: s.seq.stock,
        product_id: r.product_id,
        delta: r.qty,
        reason: plan.cash_description,
        created_at: t,
      });
    }

    s.seq.cash += 1;
    s.cash.push({
      id: s.seq.cash,
      company_id: cid,
      kind: "expense",
      amount_cents: plan.cash_expense_cents,
      category: plan.cash_category,
      description: plan.cash_description,
      sale_id: sale.id,
      occurred_at: t,
    });

    save(s);
    return { ...sale, lines };
  },

  list_cash_movements(token?: string | null): CashMovement[] {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return filterByCompanyId(s.cash, cid).sort((a, b) =>
      b.occurred_at.localeCompare(a.occurred_at),
    );
  },

  list_expense_documents(token?: string | null): ExpenseDocument[] {
    const s = load();
    const cid = sessionCompanyId(s, token);
    return filterByCompanyId(s.expenses, cid).sort((a, b) => b.created_at.localeCompare(a.created_at));
  },

  upsert_expense_document(input: ExpenseDocumentInput, token?: string | null): ExpenseDocument {
    const s = load();
    const user = requireSession(s, token);
    const cid = sessionCompanyId(s, token);
    if (!input.title?.trim()) throw new Error("El título del gasto es obligatorio.");
    if ((input.total_cents ?? 0) < 0 || (input.base_cents ?? 0) < 0 || (input.vat_cents ?? 0) < 0) throw new Error("Los importes del gasto no pueden ser negativos.");
    const nowTs = now();
    const existing = input.id ? s.expenses.find((item) => item.id === input.id && item.company_id === cid) : undefined;
    const saved: ExpenseDocument = {
      id: existing?.id ?? ++s.seq.expense, company_id: cid,
      status: input.status ?? existing?.status ?? "review", kind: input.kind ?? existing?.kind ?? "invoice",
      title: input.title.trim(), supplier_name: input.supplier_name ?? existing?.supplier_name ?? "",
      supplier_tax_id: input.supplier_tax_id ?? existing?.supplier_tax_id ?? "", invoice_number: input.invoice_number ?? existing?.invoice_number ?? "",
      issued_at: input.issued_at !== undefined ? input.issued_at : existing?.issued_at ?? null, accounting_date: input.accounting_date !== undefined ? input.accounting_date : existing?.accounting_date ?? input.issued_at ?? null, deductible: input.deductible !== undefined ? input.deductible : existing?.deductible ?? true, deduction_period: input.deduction_period !== undefined ? input.deduction_period : existing?.deduction_period ?? null, due_at: input.due_at !== undefined ? input.due_at : existing?.due_at ?? null,
      project_id: input.project_id !== undefined ? input.project_id : existing?.project_id ?? null, category: input.category ?? existing?.category ?? "otros",
      base_cents: input.base_cents ?? existing?.base_cents ?? 0, vat_rate: input.vat_rate ?? existing?.vat_rate ?? 21,
      vat_cents: input.vat_cents ?? existing?.vat_cents ?? 0, withholding_cents: input.withholding_cents ?? existing?.withholding_cents ?? 0,
      total_cents: input.total_cents ?? existing?.total_cents ?? 0, paid_cents: existing?.paid_cents ?? 0, payment_status: existing?.payment_status ?? "pending", currency: input.currency ?? existing?.currency ?? "EUR", notes: input.notes ?? existing?.notes ?? "",
      attachments: input.attachments ?? existing?.attachments ?? [], source: input.source ?? existing?.source ?? "manual", source_phone: input.source_phone ?? existing?.source_phone ?? null,
      ocr_confidence: input.ocr_confidence !== undefined ? input.ocr_confidence : existing?.ocr_confidence ?? null, created_by: existing?.created_by ?? user.id,
      created_at: existing?.created_at ?? nowTs, updated_at: nowTs, approved_at: input.status === "approved" || input.status === "paid" ? (existing?.approved_at ?? nowTs) : existing?.approved_at ?? null,
    };
    if (existing) Object.assign(existing, saved); else s.expenses.push(saved);
    save(s);
    return { ...saved };
  },

  reanalyze_expense_document(_id: number, token?: string | null): ExpenseDocument {
    const s = load();
    requireSession(s, token);
    throw new Error("La relectura con IA requiere el servidor central.");
  },

  approve_expense_document(id: number, token?: string | null): ExpenseDocument {
    const s = load();
    const user = requireSession(s, token);
    const cid = sessionCompanyId(s, token);
    const expense = s.expenses.find((item) => item.id === id && item.company_id === cid);
    if (!expense) throw new Error("Gasto no encontrado.");
    expense.status = "approved";
    expense.approved_at = now();
    expense.updated_at = expense.approved_at;
    s.seq.cash += 1;
    s.cash.push({ id: s.seq.cash, company_id: cid, project_id: expense.project_id, kind: "expense", amount_cents: expense.total_cents, category: expense.category, description: `${expense.title}${expense.supplier_name ? ` · ${expense.supplier_name}` : ""}`, sale_id: null, occurred_at: expense.approved_at });
    void user;
    save(s);
    return { ...expense };
  },

  list_expense_payments(expenseId: number, token?: string | null): ExpensePayment[] {
    const s = load();
    const cid = sessionCompanyId(s, token);
    return s.expensePayments.filter((payment) => payment.expense_id === expenseId && payment.company_id === cid).sort((a, b) => b.paid_at.localeCompare(a.paid_at));
  },

  add_expense_payment(input: ExpensePaymentInput, token?: string | null): ExpensePayment {
    const s = load();
    const user = requireSession(s, token);
    const cid = sessionCompanyId(s, token);
    const expense = s.expenses.find((item) => item.id === input.expense_id && item.company_id === cid);
    if (!expense) throw new Error("Factura recibida no encontrada");
    if (expense.status === "rejected") throw new Error("No se puede pagar un documento rechazado");
    const amount = Math.round(Number(input.amount_cents));
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("El importe debe ser mayor que cero");
    const paid = expense.paid_cents ?? 0;
    if (amount > expense.total_cents - paid) throw new Error("El pago supera el importe pendiente");
    s.seq.expensePayment += 1;
    const paid_at = input.paid_at || now();
    const payment: ExpensePayment = { id: s.seq.expensePayment, expense_id: expense.id, company_id: cid, amount_cents: amount, paid_at, method: input.method ?? "bank_transfer", notes: input.notes?.trim() ?? "", created_by: user.id };
    s.expensePayments.push(payment);
    expense.paid_cents = paid + amount;
    expense.payment_status = expense.paid_cents >= expense.total_cents ? "paid" : "partial";
    if (expense.payment_status === "paid") expense.status = "paid";
    expense.updated_at = now();
    s.seq.cash += 1;
    s.cash.push({ id: s.seq.cash, company_id: cid, project_id: expense.project_id, kind: "expense", amount_cents: amount, category: "pago_factura_recibida", description: `Pago ${expense.title}`, sale_id: null, occurred_at: paid_at });
    save(s);
    return payment;
  },

  list_invoices(token?: string | null): Invoice[] {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return filterByCompanyId(s.invoices, cid).sort((a, b) => b.issued_at.localeCompare(a.issued_at));
  },

  issue_invoice(input: InvoiceInput, token?: string | null): Invoice {
    const s = load();
    const user = requireSession(s, token);
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    if (input.draft_id) {
      const draft = s.invoices.find((item) => item.id === input.draft_id && item.company_id === cid);
      if (!draft) throw new Error("Borrador no encontrado");
      if (draft.status !== "draft") throw new Error("Solo se pueden modificar facturas en borrador");
      if (!input.lines?.length) throw new Error("La factura debe tener al menos una línea");
      const company = s.companies.find((item) => item.id === cid);
      if (!company) throw new Error("Empresa no encontrada");
      const customer = input.customer_id ? s.customers.find((item) => item.id === input.customer_id && (item.company_id ?? 1) === cid) ?? null : (input.customer_name || input.customer_nif || input.customer_email ? { id: 0, company_id: cid, name: input.customer_name?.trim() || "Cliente contado", email: input.customer_email?.trim() || "", phone: "", nif: input.customer_nif?.trim() || "", notes: "", created_at: now() } : null);
      const next = buildManualInvoice({ id: draft.id, company, customer, lines: input.lines, invoice: { ...input, status: input.status ?? "issued" }, created_by: draft.created_by, number: draft.number, issued_at: (input.status ?? "issued") === "issued" ? now() : draft.issued_at, profile: s.fiscalProfiles.find((item) => item.company_id === cid) ?? null });
      s.invoices = s.invoices.map((item) => item.id === draft.id ? next : item);
      if (next.status === "issued") appendVerifactuRecord(s, next, "alta");
      save(s);
      return { ...next };
    }
    if (input.rectifies_invoice_id) {
      const base = s.invoices.find((item) => item.id === input.rectifies_invoice_id && item.company_id === cid);
      if (!base) throw new Error("Factura original no encontrada");
      if (base.status !== "issued") throw new Error("Solo se pueden rectificar facturas emitidas");
      const company = s.companies.find((item) => item.id === cid);
      if (!company) throw new Error("Empresa no encontrada");
      const series = (input.series ?? base.series).trim().toUpperCase() || base.series;
      const year = new Date().getFullYear();
      const count = s.invoices.filter((item) => item.company_id === cid && item.series === series && item.issued_at.startsWith(String(year))).length + 1;
      s.seq.invoice += 1;
      const rectifying = buildRectifyingInvoice({ id: s.seq.invoice, base, number: `${year}-${String(count).padStart(5, "0")}`, created_by: user.id, notes: input.notes });
      rectifying.series = series;
      rectifying.operation_date = input.operation_date || base.operation_date;
      s.invoices.push(rectifying);
      appendVerifactuRecord(s, rectifying, "alta");
      save(s);
      return { ...rectifying };
    }
    if (!input.sale_id && input.lines?.length) {
      const company = s.companies.find((item) => item.id === cid);
      if (!company) throw new Error("Empresa no encontrada");
      const customer = input.customer_id ? s.customers.find((item) => item.id === input.customer_id && (item.company_id ?? 1) === cid) ?? null : (input.customer_name || input.customer_nif || input.customer_email ? { id: 0, company_id: cid, name: input.customer_name?.trim() || "Cliente contado", email: input.customer_email?.trim() || "", phone: "", nif: input.customer_nif?.trim() || "", notes: "", created_at: now() } : null);
      const series = (input.series ?? s.fiscalProfiles.find((item) => item.company_id === cid)?.invoice_series ?? "F").trim().toUpperCase() || "F";
      const year = new Date().getFullYear();
      const count = s.invoices.filter((item) => item.company_id === cid && item.series === series && item.issued_at.startsWith(String(year))).length + 1;
      s.seq.invoice += 1;
      const invoice = buildManualInvoice({ id: s.seq.invoice, company, customer, lines: input.lines, invoice: input, created_by: user.id, number: `${year}-${String(count).padStart(5, "0")}`, profile: s.fiscalProfiles.find((item) => item.company_id === cid) ?? null });
      s.invoices.push(invoice);
      if (invoice.status === "issued") appendVerifactuRecord(s, invoice, "alta");
      save(s);
      return { ...invoice };
    }
    if (!input.sale_id) throw new Error("La venta o las líneas de la factura son obligatorias");
    const sale = s.sales.find((item) => item.id === input.sale_id && (item.company_id ?? 1) === cid);
    if (!sale) throw new Error("Venta no encontrada");
    const existing = s.invoices.find((item) => item.sale_id === sale.id && item.status !== "cancelled");
    if (existing) return { ...existing };
    const company = s.companies.find((item) => item.id === cid);
    if (!company) throw new Error("Empresa no encontrada");
    const customer = sale.customer_id == null ? null : s.customers.find((item) => item.id === sale.customer_id && (item.company_id ?? 1) === cid) ?? null;
    const series = (input.series ?? s.fiscalProfiles.find((item) => item.company_id === cid)?.invoice_series ?? "F").trim().toUpperCase() || "F";
    const year = new Date().getFullYear();
    const count = s.invoices.filter((item) => item.company_id === cid && item.series === series && item.issued_at.startsWith(String(year))).length + 1;
    s.seq.invoice += 1;
    const invoice = buildInvoiceFromSale({ id: s.seq.invoice, company, customer, sale, lines: s.saleLines.filter((line) => line.sale_id === sale.id), invoice: input, created_by: user.id, number: `${year}-${String(count).padStart(5, "0")}`, profile: s.fiscalProfiles.find((item) => item.company_id === cid) ?? null });
    s.invoices.push(invoice);
    if (invoice.status === "issued") appendVerifactuRecord(s, invoice, "alta");
    save(s);
    return { ...invoice };
  },

  cancel_invoice(id: number, token?: string | null): Invoice {
    const s = load();
    requireSession(s, token);
    const cid = sessionCompanyId(s, token);
    const invoice = s.invoices.find((item) => item.id === id && item.company_id === cid);
    if (!invoice) throw new Error("Factura no encontrada");
    if (invoice.status === "cancelled") return { ...invoice };
    const wasIssued = invoice.status === "issued";
    invoice.status = "cancelled";
    invoice.updated_at = now();
    if (wasIssued) appendVerifactuRecord(s, invoice, "anulacion");
    save(s);
    return { ...invoice };
  },

  list_verifactu_records(token?: string | null): VerifactuRecord[] {
    const s = load();
    const cid = sessionCompanyId(s, token);
    return s.verifactuRecords.filter((record) => record.company_id === cid).sort((a, b) => b.id - a.id);
  },

  verify_verifactu_chain(token?: string | null): { ok: boolean; error?: string } {
    const s = load();
    const cid = sessionCompanyId(s, token);
    return verifyVerifactuChain(s.verifactuRecords.filter((record) => record.company_id === cid));
  },

  list_invoice_payments(invoiceId: number, token?: string | null): InvoicePayment[] {
    const s = load();
    const cid = sessionCompanyId(s, token);
    return s.invoicePayments.filter((payment) => payment.invoice_id === invoiceId && payment.company_id === cid).sort((a, b) => b.paid_at.localeCompare(a.paid_at));
  },

  add_invoice_payment(input: InvoicePaymentInput, token?: string | null): InvoicePayment {
    const s = load();
    const user = requireSession(s, token);
    const cid = sessionCompanyId(s, token);
    const invoice = s.invoices.find((item) => item.id === input.invoice_id && item.company_id === cid);
    if (!invoice) throw new Error("Factura no encontrada");
    if (invoice.status !== "issued") throw new Error("Solo se pueden cobrar facturas emitidas");
    const amount = Math.round(Number(input.amount_cents));
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("El importe debe ser mayor que cero");
    if (amount > invoice.total_cents - invoice.paid_cents) throw new Error("El cobro supera el importe pendiente");
    const paid_at = input.paid_at || now();
    s.seq.invoicePayment += 1;
    const payment: InvoicePayment = { id: s.seq.invoicePayment, invoice_id: invoice.id, company_id: cid, amount_cents: amount, paid_at, method: input.method ?? "bank_transfer", notes: input.notes?.trim() ?? "", created_by: user.id };
    s.invoicePayments.push(payment);
    invoice.paid_cents += amount;
    invoice.payment_status = invoice.paid_cents >= invoice.total_cents ? "paid" : "partial";
    invoice.updated_at = now();
    s.seq.cash += 1;
    s.cash.push({ id: s.seq.cash, company_id: cid, project_id: null, kind: "income", amount_cents: amount, category: "cobro_factura", description: `Cobro ${invoice.series}-${invoice.number}`, sale_id: invoice.sale_id, occurred_at: paid_at });
    save(s);
    return payment;
  },

  create_cash_movement(input: CashInput, token?: string | null): CashMovement {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    if (input.project_id != null) {
      const project = s.workProjects.find(
        (candidate) => candidate.id === input.project_id && (candidate.company_id === cid || candidate.task_company_id === cid),
      );
      if (!project) throw new Error("Proyecto no encontrado.");
      if (project.customer_id == null) {
        throw new Error("Los proyectos propios no admiten movimientos de pago.");
      }
    }
    s.seq.cash += 1;
    const m: CashMovement = {
      id: s.seq.cash,
      company_id: cid,
      project_id: input.project_id ?? null,
      kind: input.kind,
      amount_cents: Math.abs(input.amount_cents),
      category: input.category,
      description: input.description ?? "",
      sale_id: null,
      occurred_at: input.occurred_at || now(),
    };
    s.cash.push(m);
    save(s);
    return m;
  },

  sync_project_grant_income(input: ProjectGrantIncomeInput, token?: string | null): CashMovement | null {
    const s = load();
    ensureCompanies(s);
    const activeCompanyId = sessionCompanyId(s, token);
    const project = s.workProjects.find((candidate) => candidate.id === input.project_id && (candidate.company_id === activeCompanyId || candidate.task_company_id === activeCompanyId));
    if (!project) throw new Error("Proyecto no encontrado.");
    const beneficiaryCompanyId = Number(input.beneficiary_company_id);
    if (![project.company_id, project.task_company_id].includes(beneficiaryCompanyId)) throw new Error("La empresa beneficiaria no pertenece al proyecto.");
    const cid = beneficiaryCompanyId;
    const marker = `[SUBVENCION:${input.grant_id}]`;
    const matches = (movement: CashMovement) => movement.company_id === cid && movement.category === "subvencion_cobrada" && movement.description.startsWith(marker);
    const existing = s.cash.find(matches);
    const amount = Math.max(0, Math.round(Number(input.amount_cents) || 0));
    if (!amount) {
      s.cash = s.cash.filter((movement) => !matches(movement));
      save(s);
      return null;
    }
    const values = { project_id: input.project_id, kind: "income" as const, amount_cents: amount, category: "subvencion_cobrada", description: `${marker} ${input.description}`.trim(), occurred_at: input.occurred_at || now() };
    if (existing) Object.assign(existing, values);
    else {
      s.seq.cash += 1;
      s.cash.push({ id: s.seq.cash, company_id: cid, sale_id: null, ...values });
    }
    save(s);
    return s.cash.find(matches) ?? null;
  },

  sync_company_financing_income(input: CompanyFinancingIncomeInput, token?: string | null): CashMovement | null {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const category = input.source_type === "investment" ? "inversion_recibida" : "prestamo_recibido";
    const marker = `[FINANCIACION:${input.source_type}:${input.source_id}]`;
    const matches = (movement: CashMovement) => movement.company_id === cid && movement.category === category && movement.description.startsWith(marker);
    const amount = Math.max(0, Math.round(Number(input.amount_cents) || 0));
    if (!amount) {
      s.cash = s.cash.filter((movement) => !matches(movement));
      save(s);
      return null;
    }
    const values = { project_id: null, kind: "income" as const, amount_cents: amount, category, description: `${marker} ${input.description}`.trim(), occurred_at: input.occurred_at || now() };
    const existing = s.cash.find(matches);
    if (existing) Object.assign(existing, values);
    else { s.seq.cash += 1; s.cash.push({ id: s.seq.cash, company_id: cid, sale_id: null, ...values }); }
    save(s);
    return s.cash.find(matches) ?? null;
  },

  get_cash_balance(token?: string | null): number {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return cashBalance({ ...s, cash: filterByCompanyId(s.cash, cid) });
  },

  vat_summary(from: string, to: string, token?: string | null): VatSummary {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const bucketsMap = new Map<VatRate, { base: number; vat: number; total: number }>();
    for (const r of [0, 4, 10, 21] as VatRate[]) {
      bucketsMap.set(r, { base: 0, vat: 0, total: 0 });
    }

    for (const sale of filterByCompanyId(s.sales, cid)) {
      if (!countsInBusinessTotals(sale.status)) continue;
      const d = sale.sold_at.slice(0, 10);
      if (d < from || d > to) continue;
      for (const line of s.saleLines.filter((l) => l.sale_id === sale.id)) {
        const net = remainingLineAmounts({
          id: line.id,
          product_id: line.product_id,
          qty: line.qty,
          returned_qty: line.returned_qty ?? 0,
          line_total_cents: line.line_total_cents,
          line_base_cents: line.line_base_cents,
          line_vat_cents: line.line_vat_cents,
        });
        const b = bucketsMap.get(line.vat_rate)!;
        b.base += net.base_cents;
        b.vat += net.vat_cents;
        b.total += net.total_cents;
      }
    }

    const buckets = ([0, 4, 10, 21] as VatRate[]).map((vat_rate) => {
      const b = bucketsMap.get(vat_rate)!;
      return {
        vat_rate,
        base_cents: b.base,
        vat_cents: b.vat,
        total_cents: b.total,
      };
    });

    return {
      from,
      to,
      buckets,
      base_cents: buckets.reduce((a, b) => a + b.base_cents, 0),
      vat_cents: buckets.reduce((a, b) => a + b.vat_cents, 0),
      total_cents: buckets.reduce((a, b) => a + b.total_cents, 0),
    };
  },

  list_fiscal_profiles(token?: string | null): FiscalProfile[] {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    return s.fiscalProfiles.filter((profile) => profile.company_id === cid);
  },

  upsert_fiscal_profile(input: Partial<FiscalProfile>, token?: string | null): FiscalProfile {
    const s = load();
    const user = requireSession(s, token);
    if (user.role !== "admin") throw new Error("Se requieren permisos de administrador");
    const cid = sessionCompanyId(s, token);
    const previous = s.fiscalProfiles.find((item) => item.company_id === cid);
    const regime = input.regime ?? previous?.regime ?? "general";
    const period = input.period ?? previous?.period ?? "quarterly";
    const entityType = input.entity_type ?? previous?.entity_type ?? "autonomo";
    if (!["autonomo", "sociedad", "otra"].includes(entityType)) throw new Error("Tipo de contribuyente no válido");
    if (!["general", "simplified", "recargo_equivalencia", "other"].includes(regime)) throw new Error("Régimen fiscal no válido");
    if (!["monthly", "quarterly"].includes(period)) throw new Error("Periodicidad no válida");
    const rate = Number(input.default_irpf_rate ?? previous?.default_irpf_rate ?? 0);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) throw new Error("El IRPF debe estar entre 0 y 100");
    const verifactuMode = input.verifactu_mode ?? previous?.verifactu_mode ?? "disabled";
    if (!["disabled", "test", "production"].includes(verifactuMode)) throw new Error("Modo VERI*FACTU no válido");
    const producerNif = (input.verifactu_producer_nif ?? previous?.verifactu_producer_nif ?? "").trim().toUpperCase();
    if (verifactuMode !== "disabled" && !producerNif) throw new Error("El NIF emisor es obligatorio para activar VERI*FACTU");
    const taxSetup = normalizeTaxSetup(input.tax_setup ?? previous?.tax_setup);
    if (entityType === "autonomo" && !["direct_estimation", "objective_estimation", "none"].includes(taxSetup.income_regime)) throw new Error("Selecciona el régimen de IRPF del autónomo");
    const siiEnabled = input.sii_enabled === undefined ? !!previous?.sii_enabled : !!input.sii_enabled;
    if (siiEnabled && period !== "monthly") throw new Error("El SII requiere periodicidad mensual");
    const profileCompleted = input.profile_completed === undefined ? !!previous?.profile_completed : input.profile_completed === true;
    const taxModels = deriveTaxModels({ entity_type: entityType as FiscalProfile["entity_type"], regime: regime as FiscalProfile["regime"], period: period as FiscalProfile["period"], sii_enabled: siiEnabled, profile_completed: profileCompleted, tax_setup: taxSetup });
    const profile: FiscalProfile = {
      company_id: cid,
      invoice_series: input.invoice_series?.trim().toUpperCase() || previous?.invoice_series || "F",
      regime: regime as FiscalProfile["regime"],
      period: period as FiscalProfile["period"],
      entity_type: entityType as FiscalProfile["entity_type"],
      tax_models: taxModels.map((model) => model.code),
      tax_setup: taxSetup,
      profile_completed: profileCompleted,
      irpf_enabled: !!input.irpf_enabled,
      default_irpf_rate: rate,
      sii_enabled: siiEnabled,
      verifactu_mode: verifactuMode,
      verifactu_software_id: input.verifactu_software_id?.trim() || previous?.verifactu_software_id || "hexa-crm",
      verifactu_software_name: input.verifactu_software_name?.trim() || previous?.verifactu_software_name || "Hexa CRM",
      verifactu_software_version: input.verifactu_software_version?.trim() || previous?.verifactu_software_version || "0.3.2",
      verifactu_producer_name: input.verifactu_producer_name?.trim() || previous?.verifactu_producer_name || "",
      verifactu_producer_nif: producerNif,
      updated_at: now(),
    };
    const index = s.fiscalProfiles.findIndex((item) => item.company_id === cid);
    if (index >= 0) s.fiscalProfiles[index] = profile; else s.fiscalProfiles.push(profile);
    save(s);
    return profile;
  },

  model303_draft(from: string, to: string, token?: string | null): Model303Draft {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const profile = s.fiscalProfiles.find((item) => item.company_id === cid) ?? null;
    return buildModel303Draft({
      company_id: cid,
      from,
      to,
      sales: filterByCompanyId(s.sales, cid),
      saleLines: s.saleLines,
      expenses: filterByCompanyId(s.expenses, cid),
      profile,
    });
  },

  dashboard_stats(token?: string | null): DashboardStats {
    const s = load();
    ensureCompanies(s);
    const cid = sessionCompanyId(s, token);
    const today = dayKey(now());
    const month = monthKey(now());
    let sales_today_cents = 0;
    let sales_month_cents = 0;
    let sales_today_count = 0;
    let sales_month_count = 0;
    let vat_month_cents = 0;
    let base_month_cents = 0;

    for (const sale of filterByCompanyId(s.sales, cid)) {
      if (!countsInBusinessTotals(sale.status)) continue;
      const netTotal = netSaleTotalCents({
        total_cents: sale.total_cents,
        refunded_cents: sale.refunded_cents ?? 0,
        status: sale.status,
      });
      // Net base/VAT from remaining line quantities
      let netVat = 0;
      let netBase = 0;
      for (const line of s.saleLines.filter((l) => l.sale_id === sale.id)) {
        const rem = remainingLineAmounts({
          id: line.id,
          product_id: line.product_id,
          qty: line.qty,
          returned_qty: line.returned_qty ?? 0,
          line_total_cents: line.line_total_cents,
          line_base_cents: line.line_base_cents,
          line_vat_cents: line.line_vat_cents,
        });
        netVat += rem.vat_cents;
        netBase += rem.base_cents;
      }
      if (dayKey(sale.sold_at) === today) {
        sales_today_cents += netTotal;
        sales_today_count += 1;
      }
      if (monthKey(sale.sold_at) === month) {
        sales_month_cents += netTotal;
        sales_month_count += 1;
        vat_month_cents += netVat;
        base_month_cents += netBase;
      }
    }

    return {
      sales_today_cents,
      sales_month_cents,
      sales_today_count,
      sales_month_count,
      cash_balance_cents: cashBalance({
        ...s,
        cash: filterByCompanyId(s.cash, cid),
      }),
      low_stock: filterByCompanyId(s.products, cid).filter(
        (p) => p.active && p.stock <= p.min_stock,
      ),
      vat_month_cents,
      base_month_cents,
    };
  },

  get_settings(token?: string | null): Settings {
    const s = load();
    auth(s, token);
    return s.settings;
  },

  update_settings(partial: Partial<Settings>, token?: string | null): Settings {
    const s = load();
    requireAdmin(s, token);
    s.settings = { ...s.settings, ...partial };
    save(s);
    return s.settings;
  },

  async ai_chat(messages: AiMessage[], token?: string | null): Promise<AiChatResult> {
    const s = load();
    auth(s, token);
    const stats = this.dashboard_stats(token);
    const low = stats.low_stock.map((p) => `${p.name} (${p.stock})`).join(", ") || "ninguno";

    // Yesterday (local) for questions like "¿cuánto ganamos ayer?"
    const yesterday = (() => {
      const d = new Date(now());
      d.setDate(d.getDate() - 1);
      return dayKey(d.toISOString());
    })();
    let sales_yesterday_cents = 0;
    let sales_yesterday_count = 0;
    for (const sale of s.sales) {
      if (!countsInBusinessTotals(sale.status)) continue;
      if (dayKey(sale.sold_at) === yesterday) {
        sales_yesterday_cents += sale.total_cents;
        sales_yesterday_count += 1;
      }
    }

    const context = {
      tienda: s.settings.shop_name,
      fecha_hoy: dayKey(now()),
      ventas_hoy_eur: (stats.sales_today_cents / 100).toFixed(2),
      tickets_hoy: stats.sales_today_count,
      ventas_ayer_eur: (sales_yesterday_cents / 100).toFixed(2),
      tickets_ayer: sales_yesterday_count,
      ventas_mes_eur: (stats.sales_month_cents / 100).toFixed(2),
      tickets_mes: stats.sales_month_count,
      caja_eur: (stats.cash_balance_cents / 100).toFixed(2),
      iva_mes_eur: (stats.vat_month_cents / 100).toFixed(2),
      stock_bajo: low,
      productos: s.products
        .filter((p) => p.active)
        .slice(0, 20)
        .map((p) => ({
          name: p.name,
          stock: p.stock,
          pvp: (p.price_cents / 100).toFixed(2),
          iva: p.vat_rate,
        })),
    };

    const system = `Eres el asistente de la tienda "${s.settings.shop_name}" en España.
Responde en español, breve y práctico. Precios en EUR con IVA incluido.
Contexto actual (JSON compacto): ${JSON.stringify(context)}
No inventes datos fuera del contexto. Si falta info, dilo.`;

    const ollamaUrl = (s.settings.ollama_url ?? "").trim();
    if (!ollamaUrl) {
      return {
        reply: "No hay URL de Ollama configurada. En el modo local del navegador configura Ollama en Ajustes → Asistente IA.",
        model: s.settings.ollama_model,
        offline: true,
      };
    }

    try {
      const baseUrl = ollamaUrl.replace(/\/$/, "");
      // think:false required for qwen3.5 / reasoning models (empty content otherwise).
      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          ollamaChatBody(s.settings.ollama_model, [
            { role: "system", content: system },
            ...messages,
          ]),
        ),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Ollama HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
      }
      const data = (await res.json()) as {
        message?: { content?: string; thinking?: string };
        model?: string;
        error?: string;
      };
      if (data.error) {
        throw new Error(data.error);
      }
      const reply = extractOllamaReply(data.message);
      return {
        reply,
        model: data.model || s.settings.ollama_model,
      };
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      const offline = /fetch|network|Failed to fetch|ECONNREFUSED|connect/i.test(detail);
      return {
        reply: offline
          ? "No puedo conectar con Ollama. Comprueba que `ollama serve` está activo y el modelo está instalado. La app sigue funcionando sin IA."
          : `Error de Ollama: ${detail}`,
        model: s.settings.ollama_model,
        offline: true,
      };
    }
  },

  ollama_health(token?: string | null): Promise<AiHealth> {
    const s = load();
    auth(s, token);
    const baseUrl = (s.settings.ollama_url ?? "").trim().replace(/\/$/, "");
    if (!baseUrl) {
      return Promise.resolve({
        ok: false,
        models: [],
        provider: "ollama",
        configured: false,
        active_model: s.settings.ollama_model,
        openai_key_configured: false,
        error: "Configura Ollama local en Ajustes → Asistente IA (el navegador no guarda claves de OpenAI).",
      });
    }
    return fetch(`${baseUrl}/api/tags`)
      .then(async (res) => {
        if (!res.ok) {
          return {
            ok: false,
            models: [] as string[],
            provider: "ollama" as const,
            configured: true,
            active_model: s.settings.ollama_model,
            openai_key_configured: false,
            error: `Ollama respondió con HTTP ${res.status}`,
          };
        }
        const data = (await res.json()) as { models?: { name: string }[] };
        return {
          ok: true,
          models: (data.models ?? []).map((m) => m.name),
          provider: "ollama" as const,
          configured: true,
          active_model: s.settings.ollama_model,
          openai_key_configured: false,
        };
      })
      .catch(() => ({
        ok: false,
        models: [] as string[],
        provider: "ollama" as const,
        configured: true,
        active_model: s.settings.ollama_model,
        openai_key_configured: false,
        error: "Ollama offline — revisa Ajustes / ollama serve",
      }));
  },

  async reset_demo(token?: string | null): Promise<void> {
    const s = load();
    if (s.users.length) requireAdmin(s, token);
    const fresh = seed();
    const users = await defaultUsers(now());
    fresh.users = users;
    fresh.seq.user = 2;
    save(fresh);
  },

  /** Full store export (admin). Versioned + checksum — see docs/BACKUP.md */
  async export_backup(token?: string | null): Promise<BackupEnvelope> {
    const s = load();
    requireAdmin(s, token);
    const createdAt = now();
    s.settings.last_backup_at = createdAt;
    save(s);
    // Strip session tokens from backup for safer transport
    const { sessions: _s, ...rest } = s;
    const backup = await createBackupEnvelope({ ...rest, sessions: {} });
    return backup;
  },

  /** Validate and restore store from envelope (admin). Rejects corrupt copies. */
  async restore_backup(raw: unknown, token?: string | null): Promise<void> {
    const s = load();
    requireAdmin(s, token);
    const v = await validateBackup(raw);
    if (!v.ok) throw new Error(v.error);
    const payload = v.envelope.payload as Store;
    if (!payload || !Array.isArray(payload.products) || !Array.isArray(payload.users)) {
      throw new Error("Copia inválida: estructura de tienda incompleta.");
    }
    const warehouses = Array.isArray(payload.warehouses) ? payload.warehouses : [];
    const stockLocations = Array.isArray(payload.stockLocations) ? payload.stockLocations : [];
    const stockBalances = Array.isArray(payload.stockBalances) ? payload.stockBalances : [];
    const inventoryMovements = Array.isArray(payload.inventoryMovements) ? payload.inventoryMovements : [];
    const workCategories = Array.isArray(payload.workCategories) ? payload.workCategories : [];
    const workProjects = Array.isArray(payload.workProjects)
      ? payload.workProjects.map(normalizeWorkProject)
      : [];
    const workItems = Array.isArray(payload.workItems) ? payload.workItems : [];
    const expenses = Array.isArray(payload.expenses) ? payload.expenses : [];
    const invoices = Array.isArray(payload.invoices) ? payload.invoices : [];
    const invoicePayments = Array.isArray(payload.invoicePayments) ? payload.invoicePayments : [];
    const expensePayments = Array.isArray(payload.expensePayments) ? payload.expensePayments : [];
    const verifactuRecords = Array.isArray(payload.verifactuRecords) ? payload.verifactuRecords : [];
    const seq = {
      product: payload.seq?.product ?? 0,
      customer: payload.seq?.customer ?? 0,
      sale: payload.seq?.sale ?? 0,
      line: payload.seq?.line ?? 0,
      cash: payload.seq?.cash ?? 0,
      expense: payload.seq?.expense ?? expenses.length,
      invoice: payload.seq?.invoice ?? invoices.length,
      invoicePayment: payload.seq?.invoicePayment ?? invoicePayments.length,
      expensePayment: payload.seq?.expensePayment ?? expensePayments.length,
      verifactuRecord: payload.seq?.verifactuRecord ?? verifactuRecords.length,
      stock: payload.seq?.stock ?? 0,
      user: payload.seq?.user ?? 0,
      company: payload.seq?.company ?? 0,
      workCategory: payload.seq?.workCategory ?? 0,
      workProject: payload.seq?.workProject ?? 0,
      workItem: payload.seq?.workItem ?? 0,
      warehouse: payload.seq?.warehouse ?? warehouses.length,
      stockLocation: payload.seq?.stockLocation ?? stockLocations.length,
      inventoryMovement: payload.seq?.inventoryMovement ?? inventoryMovements.length,
      pluginAuditLog: payload.seq?.pluginAuditLog ?? 0,
    };
    // Keep current sessions empty after restore — force re-login
    save({
      ...payload,
      warehouses,
      stockLocations,
      stockBalances,
      inventoryMovements,
      workCategories,
      workProjects,
      workItems,
      expenses,
      invoices,
      invoicePayments,
      expensePayments,
      verifactuRecords,
      seq,
      sessions: {},
    });
  },

  /* -------------------------------------------------------------
     Módulo Trabajo (Multiempresa) Browser Implementation
     ------------------------------------------------------------- */

  async listWorkProjects(status_filter?: string, token?: string | null): Promise<WorkProject[]> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    let projects = s.workProjects.filter((p) => p.company_id === companyId || p.task_company_id === companyId);
    if (status_filter && status_filter.trim() !== "" && status_filter !== "all") {
      projects = projects.filter((p) => p.status === status_filter.trim());
    }
    return projects.map((p) => ({ ...p }));
  },

  async getWorkProject(reference: number | string, token?: string | null): Promise<WorkProject> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    const numericId = typeof reference === "number" || /^\d+$/.test(reference)
      ? Number(reference)
      : null;
    const proj = s.workProjects.find(
      (p) =>
        (p.company_id === companyId || p.task_company_id === companyId) &&
        (p.uid === String(reference) || (numericId !== null && p.id === numericId)),
    );
    if (!proj) throw new Error("Proyecto no encontrado.");
    return { ...proj };
  },

  async upsertWorkProject(input: WorkProjectInput, token?: string | null): Promise<WorkProject> {
    const s = load();
    const user = requireAdminProjectManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    const existingForInput = input.id != null
      ? s.workProjects.find((p) => p.id === input.id && (p.company_id === companyId || p.task_company_id === companyId))
      : undefined;

    const name = (input.name ?? "").trim();
    if (!name) throw new Error("El nombre del proyecto es obligatorio.");
    if (input.documents) {
      const documentError = validateProjectDocuments(input.documents);
      if (documentError) throw new Error(documentError);
    }
    const logoError = validateProjectLogo(input.logo_data_url);
    if (logoError) throw new Error(logoError);
    if (input.value_cents !== undefined && input.value_cents < 0) {
      throw new Error("El valor del proyecto no puede ser negativo.");
    }
    if (input.monthly_estimate_cents !== undefined && input.monthly_estimate_cents < 0) {
      throw new Error("La estimación mensual no puede ser negativa.");
    }
    const projectType = input.project_type ?? existingForInput?.project_type ?? (input.customer_id != null ? "client" : "own");
    if (!["own", "client", "internal"].includes(projectType)) throw new Error("Tipo de proyecto no válido.");
    // Keep older API callers valid: before project_type existed, a customer_id
    // alone represented client work. New explicit classifications must name
    // the legal company as well.
    if (projectType === "internal" && input.client_company_id == null && input.project_type !== undefined) throw new Error("Selecciona la empresa propietaria.");
    const requestedClientCompanyId = input.client_company_id !== undefined
      ? input.client_company_id
      : (existingForInput?.client_company_id ?? null);
    // Own products belong only to the managing studio. Any stale company or
    // contact from a previous client/internal classification is discarded.
    const clientCompanyId = projectType === "own" ? null : requestedClientCompanyId;
    if (clientCompanyId != null && !s.companies.some((company) => company.id === clientCompanyId && company.active)) throw new Error("Empresa cliente no encontrada.");
    const taskCompanyId = projectType === "internal" ? (clientCompanyId ?? null) : companyId;
    if (projectType === "internal" && taskCompanyId == null) throw new Error("Selecciona la empresa propietaria.");
    if (taskCompanyId != null && !s.companies.some((company) => company.id === taskCompanyId && company.active)) throw new Error("Empresa de tareas no encontrada.");
    if (input.revenue_milestones) {
      const minimumMonth = new Date().toISOString().slice(0, 7);
      const milestoneMonths = new Set<string>();
      for (const milestone of input.revenue_milestones) {
        if (
          milestone.amount_cents <= 0 ||
          !/^\d{4}-\d{2}$/.test(milestone.target_month) ||
          milestone.target_month < minimumMonth ||
          milestoneMonths.has(milestone.target_month)
        ) {
          throw new Error("Cada hito mensual debe tener un importe y un mes futuro no repetido.");
        }
        milestoneMonths.add(milestone.target_month);
      }
    }
    const requestedCustomerId = input.customer_id !== undefined
      ? input.customer_id
      : (existingForInput?.customer_id ?? null);
    const customerId = projectType === "client" ? requestedCustomerId : null;
    if (
      customerId != null &&
      !s.customers.some(
        (customer) => customer.id === customerId && (customer.company_id ?? 1) === (existingForInput?.company_id ?? companyId),
      )
    ) {
      throw new Error("Cliente no encontrado en la empresa activa.");
    }

    let existing: WorkProject | undefined = existingForInput;
    if (input.id != null) {
      if (!existing) throw new Error("Proyecto no encontrado.");
    }

    const startDate = input.start_date !== undefined ? input.start_date : (existing?.start_date ?? null);
    const targetDate = input.target_date !== undefined ? input.target_date : (existing?.target_date ?? null);

    if (startDate && targetDate) {
      const startMs = new Date(startDate).getTime();
      const targetMs = new Date(targetDate).getTime();
      if (targetMs < startMs) {
        throw new Error("La fecha de fin no puede ser anterior a la fecha de inicio.");
      }
    }

    const nowTs = now();
    let saved: WorkProject;
    if (existing) {
      existing.name = name;
      existing.project_type = projectType;
      existing.client_company_id = clientCompanyId;
      existing.task_company_id = taskCompanyId ?? existing.company_id;
      existing.customer_id = customerId;
      if (input.value_cents !== undefined) existing.value_cents = input.value_cents;
      if (input.monthly_estimate_cents !== undefined) {
        existing.monthly_estimate_cents = input.monthly_estimate_cents;
      }
      if (input.revenue_target_date !== undefined) {
        existing.revenue_target_date = input.revenue_target_date;
      }
      if (input.revenue_milestones !== undefined) {
        existing.revenue_milestones = input.revenue_milestones.map((milestone, index) => ({
          id: milestone.id ?? Date.now() + index,
          amount_cents: milestone.amount_cents,
          target_month: milestone.target_month,
        }));
        existing.monthly_estimate_cents = input.revenue_milestones.reduce(
          (sum, milestone) => sum + milestone.amount_cents,
          0,
        );
      }
      if (input.documents !== undefined) {
        existing.documents = normalizeProjectDocuments(input.documents, nowTs);
      }
      if (input.requests !== undefined) existing.requests = input.requests;
      if (input.prd !== undefined) existing.prd = normalizeProjectPrd(input.prd);
      if (input.tech_stack !== undefined) existing.tech_stack = normalizeTechStack(input.tech_stack);
      if (input.brief !== undefined) existing.brief = normalizeProjectBrief(input.brief, existing.tech_stack);
      if (input.management !== undefined) existing.management = normalizeProjectManagement(input.management);
      if (input.logo_data_url !== undefined) existing.logo_data_url = input.logo_data_url;
      if (existing.project_type === "own" && !existing.logo_data_url) {
        existing.logo_data_url = s.companies.find((company) => company.id === existing.company_id)?.logo_data_url ?? "";
      }
      if (input.description !== undefined) existing.description = input.description;
      if (input.status !== undefined) existing.status = input.status;
      existing.start_date = startDate;
      existing.target_date = targetDate;
      existing.updated_at = nowTs;
      saved = existing;
    } else {
      const newId = ++s.seq.workProject;
      saved = {
        id: newId,
        uid: newProjectUid(),
        company_id: companyId,
        project_type: input.project_type ?? (customerId != null ? "client" : "own"),
        client_company_id: clientCompanyId,
        task_company_id: taskCompanyId ?? companyId,
        customer_id: customerId ?? null,
        value_cents: input.value_cents ?? 0,
        monthly_estimate_cents: input.revenue_milestones
          ? input.revenue_milestones.reduce((sum, milestone) => sum + milestone.amount_cents, 0)
          : (input.monthly_estimate_cents ?? 0),
        revenue_target_date: input.revenue_target_date ?? null,
        revenue_milestones: (input.revenue_milestones ?? []).map((milestone, index) => ({
          id: milestone.id ?? Date.now() + index,
          amount_cents: milestone.amount_cents,
          target_month: milestone.target_month,
        })),
        documents: normalizeProjectDocuments(input.documents ?? [], nowTs),
        requests: input.requests ?? [],
        prd: normalizeProjectPrd(input.prd),
        tech_stack: normalizeTechStack(input.tech_stack),
        brief: normalizeProjectBrief(input.brief, input.tech_stack),
        management: normalizeProjectManagement(input.management),
        logo_data_url: input.logo_data_url || (projectType === "own" ? (s.companies.find((company) => company.id === companyId)?.logo_data_url ?? "") : ""),
        name,
        description: input.description ?? "",
        status: input.status ?? "planned",
        start_date: startDate,
        target_date: targetDate,
        created_by: user.id,
        created_at: nowTs,
        updated_at: nowTs,
      };
      s.workProjects.push(saved);
    }
    save(s);
    return { ...saved };
  },

  async archiveWorkProject(id: number, token?: string | null): Promise<WorkProject> {
    const s = load();
    requireAdminProjectManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    const proj = s.workProjects.find((p) => p.id === id && (p.company_id === companyId || p.task_company_id === companyId));
    if (!proj) throw new Error("Proyecto no encontrado.");
    proj.status = "archived";
    proj.updated_at = now();
    save(s);
    return { ...proj };
  },

  async deleteProjectWorkItems(projectId: number, itemIds?: number[], token?: string | null): Promise<number> {
    const s = load();
    requireAdminProjectManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    const project = s.workProjects.find(
      (candidate) => candidate.id === projectId && (candidate.company_id === companyId || candidate.task_company_id === companyId),
    );
    if (!project) throw new Error("Proyecto no encontrado.");
    const taskCompanyId = project.task_company_id ?? project.company_id;

    const selectedIds = itemIds?.length ? new Set(itemIds) : null;
    const idsToDelete = new Set<number>();
    for (const item of s.workItems) {
      if (item.company_id !== taskCompanyId || item.project_id !== projectId) continue;
      if (selectedIds === null || selectedIds.has(item.id)) idsToDelete.add(item.id);
    }
    // A parent cannot be removed while leaving its subtasks orphaned.
    for (const item of s.workItems) {
      if (item.parent_id != null && idsToDelete.has(item.parent_id)) idsToDelete.add(item.id);
    }

    const previousLength = s.workItems.length;
    s.workItems = s.workItems.filter(
      (item) => !idsToDelete.has(item.id),
    );
    const deleted = previousLength - s.workItems.length;
    save(s);
    return deleted;
  },

  async listWorkItems(filters?: WorkItemFilters, token?: string | null): Promise<WorkItem[]> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    let workCompanyId = companyId;
    if (typeof filters?.project_id === "number") {
      const project = s.workProjects.find((candidate) =>
        candidate.id === filters.project_id &&
        (candidate.company_id === companyId || candidate.task_company_id === companyId)
      );
      if (!project) throw new Error("Proyecto no encontrado.");
      workCompanyId = project.task_company_id ?? project.company_id;
    }
    let items = s.workItems.filter((i) => i.company_id === workCompanyId);

    if (filters) {
      if (filters.status) items = items.filter((i) => i.status === filters.status);
      if (filters.type) items = items.filter((i) => i.type === filters.type);
      if (filters.priority) items = items.filter((i) => i.priority === filters.priority);
      if (filters.category_id !== undefined)
        items = items.filter((i) => i.category_id === filters.category_id);
      if (filters.project_id !== undefined) {
        if (filters.project_id === null) {
          items = items.filter((i) => i.project_id === null);
        } else if (typeof filters.project_id === "number") {
          items = items.filter((i) => i.project_id === filters.project_id);
        }
      }
      if (filters.assignee_id !== undefined) {
        items = items.filter((item) => {
          const parent = item.parent_id != null
            ? s.workItems.find((candidate) => candidate.id === item.parent_id)
            : null;
          return (item.assignee_id ?? parent?.assignee_id ?? null) === filters.assignee_id;
        });
      }
      if (filters.text && filters.text.trim()) {
        const q = filters.text.trim().toLowerCase();
        items = items.filter(
          (i) => i.title.toLowerCase().includes(q) || i.description.toLowerCase().includes(q)
        );
      }
    }

    items.sort((a, b) => a.sort_order - b.sort_order || b.created_at.localeCompare(a.created_at));
    return items.map((i) => populateWorkItem(i, s));
  },

  async upsertWorkItem(input: WorkItemInput, token?: string | null): Promise<WorkItem> {
    const s = load();
    const user = requireSession(s, token);
    const companyId = sessionCompanyId(s, token);

    const title = (input.title ?? "").trim();
    if (!title) throw new Error("El título es obligatorio.");
    const truncatedTitle = title.slice(0, 255);

    // Validate assignee belongs to active company
    if (input.assignee_id != null) {
      const members = await this.listWorkMembers(token);
      if (!members.some((m) => m.id === input.assignee_id)) {
        throw new Error("El responsable no pertenece a esta empresa.");
      }
    }

    let categoryId = input.category_id ?? null;
    if (input.category_name && input.category_name.trim() !== "") {
      const catName = input.category_name.trim();
      const normName = catName.toUpperCase();
      const existingCat = s.workCategories.find(
        (c) => c.company_id === companyId && c.normalized_name === normName
      );
      if (existingCat) {
        categoryId = existingCat.id;
      } else {
        const newCatId = ++s.seq.workCategory;
        const nowTs = now();
        const newCat: WorkCategory = {
          id: newCatId,
          company_id: companyId,
          name: catName,
          normalized_name: normName,
          color: "#6b7280",
          archived_at: null,
          created_at: nowTs,
          updated_at: nowTs,
        };
        s.workCategories.push(newCat);
        categoryId = newCatId;
      }
    }

    if (categoryId != null) {
      const cat = s.workCategories.find((c) => c.id === categoryId && c.company_id === companyId);
      if (!cat) throw new Error("La categoría no pertenece a esta empresa.");
    }

    if (input.project_id != null) {
      const proj = s.workProjects.find((p) => p.id === input.project_id && (p.company_id === companyId || p.task_company_id === companyId));
      if (!proj) throw new Error("El proyecto no pertenece a esta empresa.");
      if (proj.status === "archived") throw new Error("No se pueden crear ni asignar tareas a un proyecto archivado.");
    }

    let existingItem: WorkItem | undefined;
    if (input.id != null) {
      existingItem = s.workItems.find((i) => i.id === input.id && i.company_id === companyId);
      if (!existingItem) throw new Error("Tarea no encontrada.");
    }

    let parentId = input.parent_id !== undefined
      ? input.parent_id
      : (existingItem?.parent_id ?? null);
    const previousParentId = existingItem?.parent_id ?? null;
    if (parentId != null) {
      const parent = s.workItems.find((item) => item.id === parentId && item.company_id === companyId);
      if (!parent) throw new Error("La tarea padre no pertenece a esta empresa.");
      if (parent.id === input.id) throw new Error("Una tarea no puede ser su propia subtarea.");
      if (parent.parent_id != null) throw new Error("Las subtareas no pueden tener otras subtareas.");
      if (parent.status === "archived") throw new Error("No se pueden añadir subtareas a una tarea archivada.");
      if (
        input.id != null &&
        s.workItems.some(
          (item) =>
            item.parent_id === input.id &&
            item.company_id === companyId &&
            item.status !== "archived",
        )
      ) {
        throw new Error("Una tarea con subtareas no puede convertirse en subtarea.");
      }
      parentId = parent.id;
      input = { ...input, project_id: parent.project_id };
    }

    const targetStatus = input.status ?? existingItem?.status ?? "inbox";
    if (targetStatus === "done" && existingItem?.status !== "validation" && existingItem?.status !== "done") {
      throw new Error("La tarea debe pasar por Validación antes de marcarla como hecha.");
    }
    const sourceType = input.source_type !== undefined ? input.source_type : (existingItem?.source_type ?? null);
    const sourceKey = input.source_key !== undefined ? input.source_key : (existingItem?.source_key ?? null);
    const isActive = targetStatus !== "done" && targetStatus !== "archived";

    if (sourceType && sourceKey && isActive) {
      const dup = s.workItems.find(
        (i) =>
          i.company_id === companyId &&
          i.source_type === sourceType &&
          i.source_key === sourceKey &&
          i.status !== "done" &&
          i.status !== "archived" &&
          i.id !== (input.id ?? null)
      );
      if (dup) throw new Error("Ya existe una tarea activa para este origen.");
    }

    let completed_at: string | null = null;
    if (targetStatus === "done") {
      completed_at = existingItem && existingItem.status === "done" && existingItem.completed_at ? existingItem.completed_at : now();
    } else {
      completed_at = null;
    }

    const nowTs = now();
    let savedItem: WorkItem;

    if (existingItem) {
      existingItem.parent_id = parentId;
      existingItem.category_id = categoryId;
      existingItem.project_id = input.project_id !== undefined ? input.project_id : existingItem.project_id;
      existingItem.assignee_id = input.assignee_id !== undefined ? input.assignee_id : existingItem.assignee_id;
      existingItem.title = truncatedTitle;
      if (input.description !== undefined) existingItem.description = input.description;
      if (input.type !== undefined) existingItem.type = input.type;
      existingItem.status = targetStatus;
      if (input.priority !== undefined) existingItem.priority = input.priority;
      if (input.start_date !== undefined) existingItem.start_date = input.start_date;
      if (input.due_date !== undefined) existingItem.due_date = input.due_date;
      if (input.sort_order !== undefined) existingItem.sort_order = input.sort_order;
      existingItem.source_type = sourceType;
      existingItem.source_key = sourceKey;
      if (input.source_href !== undefined) existingItem.source_href = input.source_href;
      if (input.review_messages !== undefined) existingItem.review_messages = input.review_messages;
      existingItem.completed_at = completed_at;
      existingItem.updated_at = nowTs;
      savedItem = existingItem;
    } else {
      const newItemId = ++s.seq.workItem;
      savedItem = {
        id: newItemId,
        company_id: companyId,
        parent_id: parentId,
        category_id: categoryId,
        project_id: input.project_id ?? null,
        assignee_id: input.assignee_id ?? null,
        created_by: user.id,
        title: truncatedTitle,
        description: input.description ?? "",
        type: input.type ?? "task",
        status: targetStatus,
        priority: input.priority ?? "normal",
        start_date: input.start_date ?? null,
        due_date: input.due_date ?? null,
        sort_order: input.sort_order ?? 0,
        source_type: sourceType,
        source_key: sourceKey,
        source_href: input.source_href ?? null,
        completed_at,
        review_messages: input.review_messages ?? [],
        created_at: nowTs,
        updated_at: nowTs,
      };
      s.workItems.push(savedItem);
    }

    if (previousParentId != null && previousParentId !== parentId) {
      syncWorkItemParent(s, { ...savedItem, parent_id: previousParentId }, nowTs);
    }
    syncWorkItemParent(s, savedItem, nowTs);
    save(s);
    return populateWorkItem(savedItem, s);
  },

  async archiveWorkItem(id: number, token?: string | null): Promise<WorkItem> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    const item = s.workItems.find((i) => i.id === id && i.company_id === companyId);
    if (!item) throw new Error("Tarea no encontrada.");
    item.status = "archived";
    item.completed_at = null;
    item.updated_at = now();
    syncWorkItemParent(s, item, item.updated_at);
    save(s);
    return populateWorkItem(item, s);
  },

  async listWorkCategories(token?: string | null): Promise<WorkCategory[]> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    return s.workCategories
      .filter((c) => c.company_id === companyId && c.archived_at === null)
      .map((c) => ({ ...c }));
  },

  async upsertWorkCategory(
    input: { id?: number | null; name: string; color?: string },
    token?: string | null
  ): Promise<WorkCategory> {
    const s = load();
    requireAdminCategoryManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    const trimmed = (input.name ?? "").trim();
    if (!trimmed) throw new Error("El nombre de la categoría es obligatorio.");
    const normName = trimmed.toUpperCase();

    if (input.id) {
      const cat = s.workCategories.find((c) => c.id === input.id && c.company_id === companyId);
      if (!cat) throw new Error("Categoría no encontrada.");
      const dup = s.workCategories.find(
        (c) => c.company_id === companyId && c.normalized_name === normName && c.id !== input.id
      );
      if (dup) throw new Error("Ya existe una categoría con ese nombre.");
      cat.name = trimmed;
      cat.normalized_name = normName;
      if (input.color) cat.color = input.color;
      cat.updated_at = now();
      save(s);
      return { ...cat };
    }

    const dup = s.workCategories.find(
      (c) => c.company_id === companyId && c.normalized_name === normName && c.archived_at === null
    );
    if (dup) throw new Error("Ya existe una categoría con ese nombre.");

    const newCatId = ++s.seq.workCategory;
    const nowTs = now();
    const newCat: WorkCategory = {
      id: newCatId,
      company_id: companyId,
      name: trimmed,
      normalized_name: normName,
      color: input.color || "#3b82f6",
      archived_at: null,
      created_at: nowTs,
      updated_at: nowTs,
    };
    s.workCategories.push(newCat);
    save(s);
    return { ...newCat };
  },

  async renameWorkCategory(id: number, name: string, token?: string | null): Promise<WorkCategory> {
    return this.upsertWorkCategory({ id, name }, token);
  },

  async mergeWorkCategory(sourceId: number, targetId: number, token?: string | null): Promise<WorkCategory> {
    const s = load();
    requireAdminCategoryManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    if (sourceId === targetId) {
      throw new Error("La categoría de origen y destino no pueden ser la misma.");
    }
    const sourceCat = s.workCategories.find((c) => c.id === sourceId && c.company_id === companyId);
    const targetCat = s.workCategories.find((c) => c.id === targetId && c.company_id === companyId);
    if (!sourceCat || !targetCat) throw new Error("Categoría no encontrada.");

    const nowTs = now();
    for (const item of s.workItems) {
      if (item.company_id === companyId && item.category_id === sourceId) {
        item.category_id = targetId;
        item.updated_at = nowTs;
      }
    }
    sourceCat.archived_at = nowTs;
    sourceCat.updated_at = nowTs;
    save(s);
    return { ...targetCat };
  },

  async archiveWorkCategory(id: number, token?: string | null): Promise<WorkCategory> {
    const s = load();
    requireAdminCategoryManagement(s, token);
    const companyId = sessionCompanyId(s, token);
    const cat = s.workCategories.find((c) => c.id === id && c.company_id === companyId);
    if (!cat) throw new Error("Categoría no encontrada.");
    cat.archived_at = now();
    cat.updated_at = now();
    save(s);
    return { ...cat };
  },

  async listWorkMembers(token?: string | null): Promise<WorkMember[]> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    const result: WorkMember[] = [];
    for (const m of s.company_members) {
      if (m.company_id !== companyId) continue;
      const u = s.users.find((user) => user.id === m.user_id && user.active);
      if (u) {
        result.push({
          id: u.id,
          display_name: u.display_name,
          role: m.role || u.role,
        });
      }
    }
    return result;
  },

  async captureDashboardAlert(input: any, token?: string | null): Promise<WorkItem> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    const alertId = String(input?.alertId || input?.alert_id || input?.id || "");
    if (!alertId) throw new Error("ID de alerta obligatorio.");

    const existing = s.workItems.find(
      (item) =>
        item.company_id === companyId &&
        item.source_type === "dashboard_alert" &&
        item.source_key === alertId &&
        item.status !== "done" &&
        item.status !== "archived"
    );
    if (existing) {
      return populateWorkItem(existing, s);
    }

    let catName = "General";
    if (alertId === "stock") catName = "Inventario";
    else if (alertId === "backup") catName = "Administración";
    else if (alertId === "no-sales" || alertId === "sales-down") catName = "Ventas";

    const title = input?.title || `Alerta: ${alertId}`;
    const description = input?.detail || input?.description || "";
    const source_href = input?.href || input?.source_href || null;

    return this.upsertWorkItem(
      {
        title,
        description,
        type: "task",
        status: "inbox",
        priority: "high",
        category_name: catName,
        source_type: "dashboard_alert",
        source_key: alertId,
        source_href,
      },
      token
    );
  },

  // Snake-case aliases for RPC dispatch
  list_work_projects(status_filter?: string, token?: string | null) { return this.listWorkProjects(status_filter, token); },
  get_work_project(reference: number | string, token?: string | null) { return this.getWorkProject(reference, token); },
  upsert_work_project(input: WorkProjectInput, token?: string | null) { return this.upsertWorkProject(input, token); },
  archive_work_project(id: number, token?: string | null) { return this.archiveWorkProject(id, token); },
  delete_project_work_items(project_id: number, item_ids?: number[], token?: string | null) { return this.deleteProjectWorkItems(project_id, item_ids, token); },
  list_work_categories(token?: string | null) { return this.listWorkCategories(token); },
  upsert_work_category(input: any, token?: string | null) { return this.upsertWorkCategory(input, token); },
  merge_work_categories(args: any, token?: string | null) {
    const sourceId = Number(args?.source_category_id ?? args?.sourceId);
    const targetId = Number(args?.target_category_id ?? args?.targetId);
    return this.mergeWorkCategory(sourceId, targetId, token);
  },
  archive_work_category(id: number, token?: string | null) { return this.archiveWorkCategory(id, token); },
  list_work_members(token?: string | null) { return this.listWorkMembers(token); },
  list_work_items(filters?: WorkItemFilters, token?: string | null) { return this.listWorkItems(filters, token); },
  upsert_work_item(input: WorkItemInput, token?: string | null) { return this.upsertWorkItem(input, token); },
  archive_work_item(id: number, token?: string | null) { return this.archiveWorkItem(id, token); },
  capture_dashboard_alert(input: any, token?: string | null) { return this.captureDashboardAlert(input, token); },

  /** Snapshot before schema/migration-like operations (admin). */
  async pre_migration_backup(reason: string, token?: string | null): Promise<BackupEnvelope> {
    const s = load();
    requireAdmin(s, token);
    const { sessions: _s, ...rest } = s;
    return createPreMigrationBackup({ ...rest, sessions: {} }, reason);
  },

  async list_plugins(token?: string | null): Promise<TenantPlugin[]> {
    const s = load();
    const companyId = sessionCompanyId(s, token);
    return PLUGIN_CATALOG.map((plugin) => tenantPluginLocal(s, companyId, plugin.key));
  },

  async update_plugin(
    pluginKey: PluginKey,
    enabled: boolean,
    inputConfig: unknown,
    token?: string | null,
    secretAction?: "save" | "replace" | "remove" | "keep",
    secretInput?: string | null,
  ): Promise<TenantPlugin> {
    const s = load();
    const user = requireAdmin(s, token);
    const companyId = sessionCompanyId(s, token);
    pluginDefinition(pluginKey);
    const config = sanitizePluginConfig(pluginKey, inputConfig);

    const rawInput = inputConfig && typeof inputConfig === "object" ? (inputConfig as Record<string, unknown>) : {};
    const action = secretAction ?? (rawInput.secret_action as "save" | "replace" | "remove" | "keep" | undefined);
    const rawSecret = secretInput ?? (typeof rawInput.secret === "string" ? rawInput.secret : null);

    if (!s.tenantPlugins) s.tenantPlugins = [];
    const index = s.tenantPlugins.findIndex(
      (p) => p.company_id === companyId && p.plugin_key === pluginKey,
    );
    const existing = index >= 0 ? s.tenantPlugins[index] : null;

    let secretConfigured = existing?.secret_configured ?? false;
    if ((pluginKey === "stripe_mcp" || pluginKey === "google_drive") && action) {
      if (action === "save" || action === "replace") {
        if (!rawSecret || !rawSecret.trim()) {
          throw new Error(`Debes proporcionar una credencial válida de ${pluginKey === "google_drive" ? "Google Drive" : "Stripe"}`);
        }
        secretConfigured = true;
        setLocalPluginSecret(companyId, pluginKey, rawSecret.trim());
      } else if (action === "remove") {
        secretConfigured = false;
        setLocalPluginSecret(companyId, pluginKey, null);
      }
    }

    const updatedRecord: StoredTenantPlugin = {
      company_id: companyId,
      plugin_key: pluginKey,
      enabled,
      config,
      secret_configured: secretConfigured,
      last_error: null,
      updated_at: now(),
    };

    if (index >= 0) {
      s.tenantPlugins[index] = updatedRecord;
    } else {
      s.tenantPlugins.push(updatedRecord);
    }
    save(s);

    const secretLabel = pluginKey === "google_drive" ? "Google Drive" : "Stripe";
    const auditSummary = action === "remove"
      ? `Credencial de ${secretLabel} eliminada`
      : action === "replace"
        ? `Credencial de ${secretLabel} reemplazada`
        : action === "save"
          ? `Credencial de ${secretLabel} guardada`
          : enabled
            ? "Configuración guardada y plugin activado"
            : "Plugin desactivado";

    pluginAuditLocal(
      s,
      companyId,
      user.id,
      pluginKey,
      action === "remove" ? "secret_removed" : enabled ? "enabled_or_updated" : "disabled",
      null,
      "ok",
      auditSummary,
    );
    return tenantPluginLocal(s, companyId, pluginKey);
  },

  async test_plugin(
    pluginKey: PluginKey,
    token?: string | null,
  ): Promise<PluginTestResult> {
    const s = load();
    const user = requireAdmin(s, token);
    const companyId = sessionCompanyId(s, token);
    pluginDefinition(pluginKey);
    const plugin = tenantPluginLocal(s, companyId, pluginKey);
    if (!plugin.enabled) {
      pluginAuditLocal(
        s,
        companyId,
        user.id,
        pluginKey,
        "connection_test_failed",
        null,
        "error",
        "Activa y guarda el plugin antes de probarlo",
      );
      throw new Error("Activa y guarda el plugin antes de probarlo");
    }

    if ((pluginKey === "stripe_mcp" || pluginKey === "google_drive") && !plugin.secret_configured) {
      const msg = `Ingresa y guarda la credencial de ${pluginKey === "google_drive" ? "Google Drive" : "Stripe"} antes de probar la conexión`;
      pluginAuditLocal(
        s,
        companyId,
        user.id,
        pluginKey,
        "connection_test_failed",
        null,
        "error",
        msg,
      );
      throw new Error(msg);
    }

    if (!s.tenantPlugins) s.tenantPlugins = [];
    const stored = s.tenantPlugins.find(
      (p) => p.company_id === companyId && p.plugin_key === pluginKey,
    );
    if (stored) {
      stored.last_error = null;
      stored.updated_at = now();
      save(s);
    }

    if (pluginKey === "google_drive") {
      const result = await testGoogleDrive(getLocalPluginSecret(companyId, pluginKey));
      pluginAuditLocal(s, companyId, user.id, pluginKey, "connection_test_ok", null, "ok", result.message);
      return result;
    }

    const testMsg =
      pluginKey === "database_bridge"
        ? `Simulación local: Conexión simulada con éxito a ${plugin.config.display_name || "Base de datos externa"}`
        : `Simulación local: Stripe MCP simulado en entorno ${plugin.config.environment ?? "sandbox"}`;

    pluginAuditLocal(
      s,
      companyId,
      user.id,
      pluginKey,
      "connection_test_ok",
      null,
      "ok",
      testMsg,
    );

    if (pluginKey === "database_bridge") {
      return {
        ok: true,
        message: testMsg,
        details: { mode: "local", simulation: true, access_mode: plugin.config.access_mode },
      };
    }

    return {
      ok: true,
      message: testMsg,
      details: { mode: "local", simulation: true, environment: plugin.config.environment ?? "sandbox" },
    };
  },

  async upload_project_file(input: StorageUploadInput, token?: string | null): Promise<StorageUploadResult> {
    const s = load();
    const user = requireAdmin(s, token);
    const companyId = sessionCompanyId(s, token);
    const project = s.workProjects.find((item) => item.id === input.project_id && item.company_id === companyId);
    if (!project) throw new Error("Proyecto no encontrado");
    if (input.provider !== "google_drive") throw new Error("Proveedor de almacenamiento no soportado");
    const plugin = tenantPluginLocal(s, companyId, "google_drive");
    if (!plugin.enabled || !plugin.secret_configured) {
      throw new Error("Configura y activa Google Drive en Ajustes → Plugins");
    }
    const result = await uploadToGoogleDrive(plugin.config, getLocalPluginSecret(companyId, "google_drive"), {
      name: input.name,
      mime_type: input.mime_type,
      bytes: decodeBase64File(input.content_base64),
    });
    pluginAuditLocal(s, companyId, user.id, "google_drive", "file_uploaded", null, "ok", `${result.name} (${result.size} bytes)`);
    return result;
  },

  async list_plugin_tools(pluginKey: PluginKey, token?: string | null): Promise<any[]> {
    const s = load();
    requireSession(s, token);
    if (pluginKey !== "stripe_mcp") return [];
    const companyId = sessionCompanyId(s, token);
    const plugin = tenantPluginLocal(s, companyId, pluginKey);
    if (!plugin.enabled || !plugin.secret_configured) return [];
    const tools = await listStripeTools(plugin.config);
    return tools.filter((tool) => stripeToolAccess(String(tool?.name ?? ""), plugin.config).allowed);
  },

  async call_plugin_tool(
    pluginKey: PluginKey,
    toolName: string,
    args: Record<string, unknown>,
    confirmed = false,
    token?: string | null,
  ): Promise<PluginToolResult> {
    const s = load();
    const user = requireSession(s, token);
    const companyId = sessionCompanyId(s, token);
    pluginDefinition(pluginKey);
    if (pluginKey !== "stripe_mcp") throw new Error("Este plugin no expone herramientas al asistente");
    const plugin = tenantPluginLocal(s, companyId, pluginKey);
    if (!plugin.enabled) {
      pluginAuditLocal(
        s,
        companyId,
        user.id,
        pluginKey,
        "tool_requested",
        toolName,
        "blocked",
        "El plugin Stripe MCP no está activo para esta tienda",
      );
      throw new Error("El plugin Stripe MCP no está activo para esta tienda");
    }
    const access = stripeToolAccess(toolName, plugin.config);
    if (!access.allowed) {
      pluginAuditLocal(
        s,
        companyId,
        user.id,
        pluginKey,
        "tool_blocked_permission",
        toolName,
        "blocked",
        "Herramienta de Stripe no permitida en este tenant",
      );
      throw new Error("Herramienta de Stripe no permitida en este tenant");
    }
    if (access.write) {
      if (user.role !== "admin") {
        pluginAuditLocal(
          s,
          companyId,
          user.id,
          pluginKey,
          "tool_blocked_permission",
          toolName,
          "blocked",
          "Las operaciones de Stripe requieren un administrador",
        );
        throw new Error("Las operaciones de Stripe requieren un administrador");
      }
      if (!confirmed) {
        pluginAuditLocal(
          s,
          companyId,
          user.id,
          pluginKey,
          "tool_blocked_approval",
          toolName,
          "blocked",
          "Esta operación necesita confirmación explícita",
        );
        throw new Error("Esta operación necesita confirmación explícita");
      }
    }
    const resultData = {
      mode: "local",
      simulation: true,
      environment: plugin.config.environment ?? "sandbox",
      tool_name: toolName,
      args: args ?? {},
      executed_at: now(),
    };
    pluginAuditLocal(
      s,
      companyId,
      user.id,
      pluginKey,
      access.write ? "tool_write" : "tool_read",
      toolName,
      "ok",
      `Ejecución simulada local de ${toolName}`,
    );
    return {
      ok: true,
      plugin_key: pluginKey,
      tool_name: toolName,
      result: resultData,
    };
  },

  async list_plugin_logs(
    pluginKey: PluginKey,
    limit = 20,
    token?: string | null,
  ): Promise<PluginAuditLogEntry[]> {
    const s = load();
    requireAdmin(s, token);
    const companyId = sessionCompanyId(s, token);
    pluginDefinition(pluginKey);
    const maxLimit = Math.min(Math.max(1, limit), 100);
    const logs = (s.pluginAuditLogs || [])
      .filter((l) => l.company_id === companyId && l.plugin_key === pluginKey)
      .sort((a, b) => b.id - a.id)
      .slice(0, maxLimit);

    return logs.map((l) => {
      const actor = l.user_id ? s.users.find((u) => u.id === l.user_id) : null;
      return {
        id: l.id,
        company_id: l.company_id,
        user_id: l.user_id,
        actor_name: actor ? actor.display_name : "Sistema",
        plugin_key: l.plugin_key,
        action: l.action,
        tool_name: l.tool_name ?? null,
        result: l.result ?? "ok",
        summary: l.summary ?? null,
        created_at: l.created_at,
      };
    });
  },
};
