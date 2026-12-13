-- v0.5.0 parity migration for Cloudflare D1.
-- Additive and non-destructive: snapshots child rows before rebuilding `users` and `sales`
-- because D1 wraps migrations in an implicit transaction where PRAGMA foreign_keys = OFF is ignored.

-- ---------------------------------------------------------------------------
-- 1. Rebuild `users` to support role 'cliente', phone, avatar_data_url, is_master
-- ---------------------------------------------------------------------------
CREATE TABLE _mig_company_members AS
  SELECT company_id, user_id, role FROM company_members;
CREATE TABLE _mig_sessions AS
  SELECT token_hash, user_id, active_company_id, expires_at, created_at FROM sessions;
CREATE TABLE _mig_openai_oauth_states AS
  SELECT state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at, created_at FROM openai_oauth_states;
CREATE TABLE _mig_openai_oauth_connections AS
  SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at, updated_at FROM openai_oauth_connections;
CREATE TABLE _mig_inv_mov_actors AS
  SELECT id, actor_id FROM inventory_movements WHERE actor_id IS NOT NULL;

DROP TABLE company_members;
DROP TABLE sessions;
DROP TABLE openai_oauth_states;
DROP TABLE openai_oauth_connections;

CREATE TABLE users_new (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'cajero', 'cliente')),
  pin_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,
  temp_password_issued_at TEXT,
  phone TEXT NOT NULL DEFAULT '',
  avatar_data_url TEXT NOT NULL DEFAULT '',
  is_master INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO users_new (
  id, username, display_name, role, pin_hash, active,
  must_change_password, temp_password_issued_at, created_at
)
SELECT
  id, username, display_name, role, pin_hash, active,
  must_change_password, temp_password_issued_at, created_at
FROM users;

DROP TABLE users;
ALTER TABLE users_new RENAME TO users;

CREATE TABLE company_members (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'cajero',
  PRIMARY KEY (company_id, user_id)
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE openai_oauth_states (
  state TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code_verifier TEXT NOT NULL,
  nonce TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_id TEXT NOT NULL,
  ext_agent_host_id TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS openai_oauth_states_expiry_idx ON openai_oauth_states(expires_at);

CREATE TABLE openai_oauth_connections (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  ext_agent_host_id TEXT NOT NULL DEFAULT '',
  account_email TEXT NOT NULL DEFAULT '',
  account_sub TEXT NOT NULL DEFAULT '',
  granted_scopes TEXT NOT NULL DEFAULT '',
  token_ciphertext TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO company_members (company_id, user_id, role)
  SELECT company_id, user_id, role FROM _mig_company_members;
INSERT INTO sessions (token_hash, user_id, active_company_id, expires_at, created_at)
  SELECT token_hash, user_id, active_company_id, expires_at, created_at FROM _mig_sessions;
INSERT INTO openai_oauth_states (state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at, created_at)
  SELECT state, user_id, company_id, code_verifier, nonce, redirect_uri, client_id, ext_agent_host_id, expires_at, created_at FROM _mig_openai_oauth_states;
INSERT INTO openai_oauth_connections (user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at, updated_at)
  SELECT user_id, client_id, ext_agent_host_id, account_email, account_sub, granted_scopes, token_ciphertext, expires_at, updated_at FROM _mig_openai_oauth_connections;

UPDATE inventory_movements
SET actor_id = (SELECT m.actor_id FROM _mig_inv_mov_actors m WHERE m.id = inventory_movements.id)
WHERE id IN (SELECT id FROM _mig_inv_mov_actors);

DROP TABLE _mig_company_members;
DROP TABLE _mig_sessions;
DROP TABLE _mig_openai_oauth_states;
DROP TABLE _mig_openai_oauth_connections;
DROP TABLE _mig_inv_mov_actors;

-- ---------------------------------------------------------------------------
-- 2. Rebuild `sales` to replace global UNIQUE(number) with UNIQUE(company_id, number)
-- ---------------------------------------------------------------------------
CREATE TABLE _mig_sale_lines AS
  SELECT id, sale_id, product_id, qty, returned_qty, unit_price_cents, vat_rate, line_base_cents, line_vat_cents, line_total_cents
  FROM sale_lines;
CREATE TABLE _mig_cash_sale_ids AS
  SELECT id, sale_id FROM cash_movements WHERE sale_id IS NOT NULL;

DROP TABLE sale_lines;

CREATE TABLE sales_new (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  number TEXT NOT NULL,
  sold_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  subtotal_cents INTEGER NOT NULL,
  vat_cents INTEGER NOT NULL,
  total_cents INTEGER NOT NULL,
  refunded_cents INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'completed',
  UNIQUE(company_id, number)
);

INSERT INTO sales_new (
  id, company_id, customer_id, number, sold_at, subtotal_cents,
  vat_cents, total_cents, refunded_cents, notes, status
)
SELECT
  id, company_id, customer_id, number, sold_at, subtotal_cents,
  vat_cents, total_cents, refunded_cents, notes, status
FROM sales;

DROP TABLE sales;
ALTER TABLE sales_new RENAME TO sales;
CREATE INDEX IF NOT EXISTS sales_company_sold_idx ON sales(company_id, sold_at DESC);

CREATE TABLE sale_lines (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  qty INTEGER NOT NULL CHECK(qty > 0),
  returned_qty INTEGER NOT NULL DEFAULT 0 CHECK(returned_qty >= 0),
  unit_price_cents INTEGER NOT NULL,
  vat_rate INTEGER NOT NULL,
  line_base_cents INTEGER NOT NULL,
  line_vat_cents INTEGER NOT NULL,
  line_total_cents INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sale_lines_sale_idx ON sale_lines(sale_id);

INSERT INTO sale_lines (
  id, sale_id, product_id, qty, returned_qty, unit_price_cents,
  vat_rate, line_base_cents, line_vat_cents, line_total_cents
)
SELECT
  id, sale_id, product_id, qty, returned_qty, unit_price_cents,
  vat_rate, line_base_cents, line_vat_cents, line_total_cents
FROM _mig_sale_lines;

UPDATE cash_movements
SET sale_id = (SELECT m.sale_id FROM _mig_cash_sale_ids m WHERE m.id = cash_movements.id)
WHERE id IN (SELECT id FROM _mig_cash_sale_ids);

DROP TABLE _mig_sale_lines;
DROP TABLE _mig_cash_sale_ids;

-- ---------------------------------------------------------------------------
-- 3. Extend `companies` with profile & branding fields
-- ---------------------------------------------------------------------------
ALTER TABLE companies ADD COLUMN entity_type TEXT NOT NULL DEFAULT 'otra';
ALTER TABLE companies ADD COLUMN address TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN postal_code TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN city TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN province TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN country TEXT NOT NULL DEFAULT 'España';
ALTER TABLE companies ADD COLUMN email TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN phone TEXT NOT NULL DEFAULT '';
ALTER TABLE companies ADD COLUMN logo_data_url TEXT NOT NULL DEFAULT '';

-- ---------------------------------------------------------------------------
-- 4. Create v0.5.0 domain tables in strict foreign-key dependency order
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS fiscal_profiles (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  invoice_series TEXT NOT NULL DEFAULT 'F',
  regime TEXT NOT NULL DEFAULT 'general',
  period TEXT NOT NULL DEFAULT 'quarterly',
  entity_type TEXT NOT NULL DEFAULT 'autonomo',
  tax_models TEXT NOT NULL DEFAULT '[]',
  tax_setup TEXT NOT NULL DEFAULT '{}',
  profile_completed INTEGER NOT NULL DEFAULT 0,
  irpf_enabled INTEGER NOT NULL DEFAULT 0,
  default_irpf_rate REAL NOT NULL DEFAULT 0,
  sii_enabled INTEGER NOT NULL DEFAULT 0,
  verifactu_mode TEXT NOT NULL DEFAULT 'disabled',
  verifactu_software_id TEXT NOT NULL DEFAULT 'hexa-crm',
  verifactu_software_name TEXT NOT NULL DEFAULT 'Hexa CRM',
  verifactu_software_version TEXT NOT NULL DEFAULT '0.3.2',
  verifactu_producer_name TEXT NOT NULL DEFAULT '',
  verifactu_producer_nif TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO fiscal_profiles (company_id)
SELECT id FROM companies WHERE active = 1;

CREATE TABLE IF NOT EXISTS work_categories (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#6b7280',
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (company_id, normalized_name)
);
CREATE INDEX IF NOT EXISTS idx_work_categories_company ON work_categories(company_id);

CREATE TABLE IF NOT EXISTS work_projects (
  id INTEGER PRIMARY KEY,
  uid TEXT NOT NULL UNIQUE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_type TEXT NOT NULL DEFAULT 'own' CHECK (project_type IN ('own', 'client', 'internal')),
  client_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  task_company_id INTEGER REFERENCES companies(id) ON DELETE SET NULL,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  value_cents INTEGER NOT NULL DEFAULT 0 CHECK (value_cents >= 0),
  monthly_estimate_cents INTEGER NOT NULL DEFAULT 0 CHECK (monthly_estimate_cents >= 0),
  revenue_target_date TEXT,
  documents TEXT NOT NULL DEFAULT '[]',
  requests TEXT NOT NULL DEFAULT '[]',
  prd TEXT NOT NULL DEFAULT '',
  tech_stack TEXT NOT NULL DEFAULT '[]',
  brief TEXT NOT NULL DEFAULT '{}',
  management TEXT NOT NULL DEFAULT '{}',
  logo_data_url TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'active', 'paused', 'done', 'archived')),
  start_date TEXT,
  target_date TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_projects_uid ON work_projects(uid);
CREATE INDEX IF NOT EXISTS idx_work_projects_company ON work_projects(company_id);
CREATE INDEX IF NOT EXISTS idx_work_projects_client_company ON work_projects(client_company_id);
CREATE INDEX IF NOT EXISTS idx_work_projects_customer ON work_projects(company_id, customer_id);

CREATE TABLE IF NOT EXISTS work_project_revenue_milestones (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES work_projects(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  target_month TEXT NOT NULL CHECK (target_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_project_revenue_milestones ON work_project_revenue_milestones(company_id, project_id, target_month);

CREATE TABLE IF NOT EXISTS project_client_access (
  project_id INTEGER NOT NULL REFERENCES work_projects(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_client_access_user ON project_client_access(user_id, project_id);

CREATE TABLE IF NOT EXISTS work_items (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  parent_id INTEGER REFERENCES work_items(id) ON DELETE CASCADE,
  category_id INTEGER REFERENCES work_categories(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES work_projects(id) ON DELETE SET NULL,
  assignee_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT 'task' CHECK (type IN ('idea', 'task', 'issue', 'milestone')),
  status TEXT NOT NULL DEFAULT 'inbox' CHECK (status IN ('inbox', 'planned', 'in_progress', 'validation', 'blocked', 'done', 'archived')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  start_date TEXT,
  due_date TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  source_type TEXT,
  source_key TEXT,
  source_href TEXT,
  completed_at TEXT,
  review_messages TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_work_items_company ON work_items(company_id);
CREATE INDEX IF NOT EXISTS idx_work_items_category ON work_items(category_id);
CREATE INDEX IF NOT EXISTS idx_work_items_project ON work_items(project_id);
CREATE INDEX IF NOT EXISTS idx_work_items_parent ON work_items(parent_id);
CREATE INDEX IF NOT EXISTS idx_work_items_assignee ON work_items(assignee_id);
CREATE INDEX IF NOT EXISTS idx_work_items_source ON work_items(company_id, source_type, source_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_items_active_source
  ON work_items (company_id, source_type, source_key)
  WHERE status NOT IN ('done', 'archived') AND source_type IS NOT NULL AND source_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS expense_documents (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'review',
  kind TEXT NOT NULL DEFAULT 'invoice',
  title TEXT NOT NULL,
  supplier_name TEXT NOT NULL DEFAULT '',
  supplier_tax_id TEXT NOT NULL DEFAULT '',
  invoice_number TEXT NOT NULL DEFAULT '',
  issued_at TEXT,
  accounting_date TEXT,
  due_at TEXT,
  deductible INTEGER NOT NULL DEFAULT 1,
  deduction_period TEXT,
  project_id INTEGER REFERENCES work_projects(id) ON DELETE SET NULL,
  category TEXT NOT NULL DEFAULT 'otros',
  base_cents INTEGER NOT NULL DEFAULT 0,
  vat_rate INTEGER NOT NULL DEFAULT 21,
  vat_cents INTEGER NOT NULL DEFAULT 0,
  withholding_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  paid_cents INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'pending',
  currency TEXT NOT NULL DEFAULT 'EUR',
  notes TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'manual',
  source_phone TEXT,
  ocr_confidence REAL,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  approved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_expense_documents_company ON expense_documents(company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS expense_payments (
  id INTEGER PRIMARY KEY,
  expense_id INTEGER NOT NULL REFERENCES expense_documents(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  method TEXT NOT NULL DEFAULT 'bank_transfer',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_expense_payments_expense ON expense_payments(expense_id, paid_at DESC);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sale_id INTEGER REFERENCES sales(id) ON DELETE SET NULL,
  project_id INTEGER REFERENCES work_projects(id) ON DELETE SET NULL,
  rectifies_invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  series TEXT NOT NULL DEFAULT 'F',
  number TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'complete',
  status TEXT NOT NULL DEFAULT 'issued',
  issued_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  operation_date TEXT NOT NULL DEFAULT (date('now')),
  due_at TEXT,
  seller_legal_name TEXT NOT NULL DEFAULT '',
  seller_nif TEXT NOT NULL DEFAULT '',
  seller_trade_name TEXT NOT NULL DEFAULT '',
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_nif TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  lines TEXT NOT NULL DEFAULT '[]',
  base_cents INTEGER NOT NULL DEFAULT 0,
  vat_cents INTEGER NOT NULL DEFAULT 0,
  irpf_rate REAL NOT NULL DEFAULT 0,
  irpf_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  paid_cents INTEGER NOT NULL DEFAULT 0,
  payment_status TEXT NOT NULL DEFAULT 'pending',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, series, number)
);
CREATE INDEX IF NOT EXISTS idx_invoices_company ON invoices(company_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_rectifies ON invoices(company_id, rectifies_invoice_id);
CREATE INDEX IF NOT EXISTS idx_invoices_project ON invoices(project_id, issued_at DESC);

CREATE TABLE IF NOT EXISTS invoice_payments (
  id INTEGER PRIMARY KEY,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  method TEXT NOT NULL DEFAULT 'bank_transfer',
  notes TEXT NOT NULL DEFAULT '',
  created_by INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invoice_payments_invoice ON invoice_payments(invoice_id, paid_at DESC);

CREATE TABLE IF NOT EXISTS budgets (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  series TEXT NOT NULL DEFAULT 'E',
  number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','accepted','rejected','expired','invoiced','cancelled')),
  operation_date TEXT NOT NULL DEFAULT (date('now')),
  due_at TEXT,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  customer_nif TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  project_explanation TEXT NOT NULL DEFAULT '',
  lines TEXT NOT NULL DEFAULT '[]',
  global_discount_type TEXT NOT NULL DEFAULT 'percent',
  global_discount_value REAL NOT NULL DEFAULT 0,
  discount_cents INTEGER NOT NULL DEFAULT 0,
  base_cents INTEGER NOT NULL DEFAULT 0,
  vat_cents INTEGER NOT NULL DEFAULT 0,
  irpf_rate REAL NOT NULL DEFAULT 0,
  irpf_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  payment_method TEXT NOT NULL DEFAULT '',
  account TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  accepted_at TEXT,
  rejected_at TEXT,
  converted_at TEXT,
  UNIQUE(company_id, series, number)
);
CREATE INDEX IF NOT EXISTS idx_budgets_company ON budgets(company_id, operation_date DESC, id DESC);

CREATE TABLE IF NOT EXISTS verifactu_records (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  record_type TEXT NOT NULL,
  issuer_nif TEXT NOT NULL,
  issuer_name TEXT NOT NULL DEFAULT '',
  invoice_series TEXT NOT NULL,
  invoice_number TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  invoice_type TEXT NOT NULL,
  vat_cents INTEGER NOT NULL DEFAULT 0,
  total_cents INTEGER NOT NULL DEFAULT 0,
  previous_hash TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'generated',
  qr_url TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_verifactu_records_company ON verifactu_records(company_id, id);

CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  tax_id TEXT NOT NULL DEFAULT '',
  social_security_number TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '',
  contract_type TEXT NOT NULL DEFAULT '',
  work_schedule TEXT NOT NULL DEFAULT '',
  collective_agreement TEXT NOT NULL DEFAULT '',
  professional_group TEXT NOT NULL DEFAULT '',
  start_date TEXT,
  end_date TEXT,
  annual_gross_cents INTEGER NOT NULL DEFAULT 0,
  payments_per_year INTEGER NOT NULL DEFAULT 12,
  iban TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','leave','ended')),
  notes TEXT NOT NULL DEFAULT '',
  documents TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id, status, last_name);

CREATE TABLE IF NOT EXISTS payrolls (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  gross_cents INTEGER NOT NULL DEFAULT 0,
  employee_ss_cents INTEGER NOT NULL DEFAULT 0,
  irpf_cents INTEGER NOT NULL DEFAULT 0,
  other_deductions_cents INTEGER NOT NULL DEFAULT 0,
  net_cents INTEGER NOT NULL DEFAULT 0,
  employer_ss_cents INTEGER NOT NULL DEFAULT 0,
  total_cost_cents INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','reviewed','paid','cancelled')),
  document_name TEXT NOT NULL DEFAULT '',
  document_url TEXT NOT NULL DEFAULT '',
  paid_at TEXT,
  cash_movement_id INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, employee_id, period)
);
CREATE INDEX IF NOT EXISTS idx_payrolls_company_period ON payrolls(company_id, period DESC);

CREATE TABLE IF NOT EXISTS tenant_plugins (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  plugin_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  config TEXT NOT NULL DEFAULT '{}',
  encrypted_secret TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, plugin_key)
);

CREATE TABLE IF NOT EXISTS plugin_audit_log (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  plugin_key TEXT NOT NULL,
  action TEXT NOT NULL,
  tool_name TEXT,
  result TEXT NOT NULL DEFAULT 'ok',
  summary TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_plugin_audit_company ON plugin_audit_log(company_id, plugin_key, id DESC);

CREATE TABLE IF NOT EXISTS company_whatsapp_links (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  phone TEXT NOT NULL,
  device_id TEXT NOT NULL,
  linked_by INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_company_whatsapp_links_phone ON company_whatsapp_links(phone);
CREATE INDEX IF NOT EXISTS idx_company_whatsapp_links_device ON company_whatsapp_links(device_id);

CREATE TABLE IF NOT EXISTS whatsapp_expense_pending (
  id INTEGER PRIMARY KEY,
  company_id INTEGER,
  user_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  chat_jid TEXT NOT NULL,
  from_phone TEXT NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT 'image',
  status TEXT NOT NULL DEFAULT 'awaiting_type',
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (device_id, message_id)
);

CREATE TABLE IF NOT EXISTS whatsapp_expense_links (
  token_hash TEXT PRIMARY KEY,
  pending_id INTEGER NOT NULL REFERENCES whatsapp_expense_pending(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (pending_id)
);
CREATE INDEX IF NOT EXISTS idx_whatsapp_expense_links_expiry ON whatsapp_expense_links(expires_at);

CREATE TABLE IF NOT EXISTS whatsapp_project_request_pending (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  from_phone TEXT NOT NULL,
  source_message_id TEXT NOT NULL DEFAULT '',
  message_text TEXT NOT NULL,
  project_options TEXT NOT NULL DEFAULT '[]',
  request_type TEXT,
  status TEXT NOT NULL DEFAULT 'awaiting_project',
  selected_project_id INTEGER REFERENCES work_projects(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_whatsapp_project_request_pending_sender ON whatsapp_project_request_pending(device_id, from_phone, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_whatsapp_project_request_source_message ON whatsapp_project_request_pending(device_id, source_message_id) WHERE source_message_id <> '';

CREATE TABLE IF NOT EXISTS whatsapp_inbound_text_messages (
  device_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  from_phone TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (device_id, message_id)
);

-- ---------------------------------------------------------------------------
-- 5. Link cash_movements to work_projects
-- ---------------------------------------------------------------------------
ALTER TABLE cash_movements ADD COLUMN project_id INTEGER REFERENCES work_projects(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_cash_movements_project ON cash_movements(company_id, project_id);
