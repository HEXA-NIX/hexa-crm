ALTER TABLE products ADD COLUMN supplier_name TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN supplier_contact TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN supplier_email TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN supplier_phone TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN fulfillment_mode TEXT NOT NULL DEFAULT 'own_stock';
ALTER TABLE products ADD COLUMN stock_location TEXT NOT NULL DEFAULT 'Almacén principal';
ALTER TABLE products ADD COLUMN condition_code TEXT NOT NULL DEFAULT 'used';
ALTER TABLE products ADD COLUMN publication_status TEXT NOT NULL DEFAULT 'published';
ALTER TABLE products ADD COLUMN sales_policy TEXT NOT NULL DEFAULT 'own_stock';
ALTER TABLE products ADD COLUMN supplier_source_status TEXT NOT NULL DEFAULT 'not_applicable';
ALTER TABLE products ADD COLUMN supply_status TEXT NOT NULL DEFAULT 'not_applicable';
ALTER TABLE products ADD COLUMN supplier_last_verified_at TEXT;
ALTER TABLE products ADD COLUMN availability_eta TEXT;
ALTER TABLE products ADD COLUMN currency TEXT NOT NULL DEFAULT 'EUR';
ALTER TABLE products ADD COLUMN image_url TEXT NOT NULL DEFAULT '';
ALTER TABLE products ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  contact TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  ordering_method TEXT NOT NULL DEFAULT 'email',
  notes TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_suppliers_company ON suppliers(company_id);

CREATE TABLE IF NOT EXISTS warehouses (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_warehouses_company ON warehouses(company_id);

CREATE TABLE IF NOT EXISTS stock_locations (
  id INTEGER PRIMARY KEY,
  warehouse_id INTEGER NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  location_type TEXT NOT NULL DEFAULT 'warehouse',
  is_default INTEGER NOT NULL DEFAULT 0,
  allow_negative_stock INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(company_id, warehouse_id, code)
);
CREATE INDEX IF NOT EXISTS idx_stock_locations_company ON stock_locations(company_id);
CREATE INDEX IF NOT EXISTS idx_stock_locations_warehouse ON stock_locations(warehouse_id);

CREATE TABLE IF NOT EXISTS stock_balances (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  location_id INTEGER NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
  on_hand INTEGER NOT NULL DEFAULT 0,
  reserved INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0,
  incoming INTEGER NOT NULL DEFAULT 0,
  available INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id, product_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_balances_product ON stock_balances(company_id, product_id);

CREATE TABLE IF NOT EXISTS inventory_movements (
  id INTEGER PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  from_location_id INTEGER REFERENCES stock_locations(id) ON DELETE SET NULL,
  to_location_id INTEGER REFERENCES stock_locations(id) ON DELETE SET NULL,
  movement_type TEXT NOT NULL,
  reason_code TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL,
  cost_cents INTEGER NOT NULL DEFAULT 0,
  effective_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT NOT NULL DEFAULT '',
  ref_type TEXT NOT NULL DEFAULT '',
  ref_id INTEGER,
  idempotency_key TEXT,
  reversed_movement_id INTEGER REFERENCES inventory_movements(id) ON DELETE SET NULL,
  is_reversal INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_company ON inventory_movements(company_id);
CREATE INDEX IF NOT EXISTS idx_inventory_movements_product ON inventory_movements(company_id, product_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_movements_idempotency ON inventory_movements(company_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

INSERT OR IGNORE INTO warehouses (company_id, code, name, is_default, active)
SELECT id, 'WH-MAIN', 'Almacén Principal', 1, 1 FROM companies;

INSERT OR IGNORE INTO stock_locations (warehouse_id, company_id, code, name, location_type, is_default, allow_negative_stock, active)
SELECT w.id, w.company_id, 'LOC-MAIN', 'Ubicación Principal', 'warehouse', 1, 0, 1
FROM warehouses w
WHERE w.code = 'WH-MAIN';

INSERT OR IGNORE INTO stock_balances (company_id, product_id, location_id, on_hand, reserved, blocked, incoming, available)
SELECT p.company_id, p.id, sl.id, p.stock, 0, 0, 0, p.stock
FROM products p
JOIN stock_locations sl ON sl.company_id = p.company_id AND sl.code = 'LOC-MAIN';
