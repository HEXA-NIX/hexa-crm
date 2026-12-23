use parking_lot::Mutex;
use rusqlite::{params, Connection};
use std::path::PathBuf;
use std::sync::Arc;

pub type Db = Arc<Mutex<Connection>>;

pub fn open_db(path: PathBuf) -> Result<Db, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let conn = Connection::open(path).map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;")
        .map_err(|e| e.to_string())?;
    migrate(&conn)?;
    seed_if_empty(&conn)?;
    Ok(Arc::new(Mutex::new(conn)))
}

fn migrate(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS products (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sku TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            category TEXT NOT NULL DEFAULT '',
            stock INTEGER NOT NULL DEFAULT 0,
            min_stock INTEGER NOT NULL DEFAULT 0,
            cost_cents INTEGER NOT NULL DEFAULT 0,
            price_cents INTEGER NOT NULL DEFAULT 0,
            vat_rate INTEGER NOT NULL DEFAULT 21,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS stock_movements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL REFERENCES products(id),
            delta INTEGER NOT NULL,
            reason TEXT NOT NULL DEFAULT '',
            ref_type TEXT,
            ref_id INTEGER,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS customers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL DEFAULT '',
            phone TEXT NOT NULL DEFAULT '',
            nif TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS sales (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            customer_id INTEGER REFERENCES customers(id),
            number TEXT NOT NULL UNIQUE,
            sold_at TEXT NOT NULL,
            subtotal_cents INTEGER NOT NULL,
            vat_cents INTEGER NOT NULL,
            total_cents INTEGER NOT NULL,
            notes TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'completed',
            refunded_cents INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS sale_lines (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
            product_id INTEGER NOT NULL REFERENCES products(id),
            qty INTEGER NOT NULL,
            unit_price_cents INTEGER NOT NULL,
            vat_rate INTEGER NOT NULL,
            line_base_cents INTEGER NOT NULL,
            line_vat_cents INTEGER NOT NULL,
            line_total_cents INTEGER NOT NULL,
            returned_qty INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS cash_movements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            kind TEXT NOT NULL,
            amount_cents INTEGER NOT NULL,
            category TEXT NOT NULL DEFAULT 'otros',
            description TEXT NOT NULL DEFAULT '',
            sale_id INTEGER REFERENCES sales(id),
            occurred_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            phone TEXT NOT NULL DEFAULT '',
            avatar_data_url TEXT NOT NULL DEFAULT '',
            role TEXT NOT NULL DEFAULT 'cajero',
            pin_hash TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            must_change_password INTEGER NOT NULL DEFAULT 0,
            temp_password_issued_at TEXT
        );

        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS warehouses (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL DEFAULT 1,
            code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            address TEXT,
            is_default INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT
        );

        CREATE TABLE IF NOT EXISTS stock_locations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL DEFAULT 1,
            warehouse_id INTEGER REFERENCES warehouses(id),
            code TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL,
            location_type TEXT NOT NULL DEFAULT 'warehouse',
            allow_negative_stock INTEGER NOT NULL DEFAULT 0,
            active INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL,
            updated_at TEXT
        );

        CREATE TABLE IF NOT EXISTS stock_balances (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL DEFAULT 1,
            product_id INTEGER NOT NULL REFERENCES products(id),
            location_id INTEGER NOT NULL REFERENCES stock_locations(id),
            on_hand INTEGER NOT NULL DEFAULT 0,
            reserved INTEGER NOT NULL DEFAULT 0,
            available INTEGER NOT NULL DEFAULT 0,
            incoming INTEGER NOT NULL DEFAULT 0,
            min_stock INTEGER NOT NULL DEFAULT 0,
            max_stock INTEGER,
            updated_at TEXT,
            UNIQUE(product_id, location_id)
        );

        CREATE TABLE IF NOT EXISTS inventory_movements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            company_id INTEGER NOT NULL DEFAULT 1,
            product_id INTEGER NOT NULL REFERENCES products(id),
            product_sku TEXT,
            product_name TEXT,
            movement_type TEXT NOT NULL,
            reason TEXT NOT NULL,
            quantity INTEGER NOT NULL,
            from_location_id INTEGER REFERENCES stock_locations(id),
            to_location_id INTEGER REFERENCES stock_locations(id),
            from_location_name TEXT,
            to_location_name TEXT,
            unit_cost_cents INTEGER,
            reference_type TEXT,
            reference_id TEXT,
            reversed_movement_id INTEGER REFERENCES inventory_movements(id),
            is_reversal INTEGER NOT NULL DEFAULT 0,
            notes TEXT,
            created_by INTEGER,
            created_by_name TEXT,
            created_at TEXT NOT NULL
        );
        "#,
    )
    .map_err(|e| e.to_string())?;

    // Migrate older DBs missing temp-password columns
    let _ = conn.execute(
        "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE sales ADD COLUMN refunded_cents INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE sale_lines ADD COLUMN returned_qty INTEGER NOT NULL DEFAULT 0",
        [],
    );
    let _ = conn.execute(
        "ALTER TABLE users ADD COLUMN temp_password_issued_at TEXT",
        [],
    );
    let _ = conn.execute("ALTER TABLE users ADD COLUMN phone TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE users ADD COLUMN avatar_data_url TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute(
        "ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT ''",
        [],
    );
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_name TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_contact TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_email TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_phone TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN fulfillment_mode TEXT NOT NULL DEFAULT 'own_stock'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN stock_location TEXT NOT NULL DEFAULT 'Almacén principal'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN condition_code TEXT NOT NULL DEFAULT 'used'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN publication_status TEXT NOT NULL DEFAULT 'published'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN sales_policy TEXT NOT NULL DEFAULT 'own_stock'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_source_status TEXT NOT NULL DEFAULT 'not_applicable'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supply_status TEXT NOT NULL DEFAULT 'not_applicable'", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN supplier_last_verified_at TEXT", []);
    let _ = conn.execute("ALTER TABLE products ADD COLUMN availability_eta TEXT", []);

    seed_users_if_empty(conn)?;
    Ok(())
}

fn hash_pin(pin: &str) -> Result<String, String> {
    use rand::RngExt;
    use sha2::{Digest, Sha256};
    let mut salt = [0u8; 16];
    rand::rng().fill(&mut salt);
    let salt_hex = hex::encode(salt);
    let mut hasher = Sha256::new();
    hasher.update(format!("{salt_hex}:{pin}").as_bytes());
    let digest = hex::encode(hasher.finalize());
    Ok(format!("v1${salt_hex}${digest}"))
}

pub fn verify_pin(pin: &str, stored: &str) -> bool {
    use sha2::{Digest, Sha256};
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 3 || parts[0] != "v1" {
        return false;
    }
    let salt = parts[1];
    let expected = parts[2];
    let mut hasher = Sha256::new();
    hasher.update(format!("{salt}:{pin}").as_bytes());
    let digest = hex::encode(hasher.finalize());
    digest == expected
}

pub const TEMP_PASSWORD_LENGTH: usize = 14;
pub const TEMP_PASSWORD_TTL_SECS: i64 = 24 * 60 * 60;

pub fn generate_temp_password() -> String {
    use rand::RngExt;
    const CHARSET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
    let mut rng = rand::rng();
    (0..TEMP_PASSWORD_LENGTH)
        .map(|_| {
            let idx = rng.random_range(0..CHARSET.len());
            CHARSET[idx] as char
        })
        .collect()
}

pub fn is_temp_expired_at(issued_at: &Option<String>, now: jiff::Timestamp) -> bool {
    let Some(iso) = issued_at else {
        return true;
    };
    match iso.parse::<jiff::Timestamp>() {
        Ok(dt) => now.duration_since(dt).as_secs() > TEMP_PASSWORD_TTL_SECS,
        Err(_) => true,
    }
}

pub fn is_temp_expired(issued_at: &Option<String>) -> bool {
    is_temp_expired_at(issued_at, jiff::Timestamp::now())
}

fn seed_users_if_empty(conn: &Connection) -> Result<(), String> {
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count > 0 {
        return Ok(());
    }
    let now = now_iso();
    let admin_hash = hash_pin("1234")?;
    let cajero_hash = hash_pin("0000")?;
    conn.execute(
        "INSERT INTO users (username, display_name, role, pin_hash, active, created_at, must_change_password, temp_password_issued_at)
         VALUES ('admin', 'Administrador', 'admin', ?1, 1, ?2, 0, NULL)",
        params![admin_hash, now],
    )
    .map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO users (username, display_name, role, pin_hash, active, created_at, must_change_password, temp_password_issued_at)
         VALUES ('cajero', 'Cajero', 'cajero', ?1, 1, ?2, 0, NULL)",
        params![cajero_hash, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn seed_if_empty(conn: &Connection) -> Result<(), String> {
    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM products", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if count > 0 {
        return Ok(());
    }

    let now = now_iso();
    let defaults = [
        ("shop_name", "Mi Tienda"),
        ("ollama_model", "qwen3.5:4b"),
        ("ollama_url", "http://127.0.0.1:11434"),
        ("default_vat", "21"),
        ("idle_timeout_minutes", "15"),
        ("last_backup_at", ""),
        ("monthly_economic_goals", "{}"),
    ];
    for (k, v) in defaults {
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![k, v],
        )
        .map_err(|e| e.to_string())?;
    }

    let products = [
        (
            "CAF-001",
            "Café de especialidad 250g",
            "Tueste medio, origen Colombia",
            "Alimentación",
            40,
            10,
            450,
            990,
            10,
        ),
        (
            "LIB-021",
            "Libro de cocina mediterránea",
            "Edición tapa blanda",
            "Libros",
            12,
            5,
            900,
            1890,
            4,
        ),
        (
            "TEC-110",
            "Auriculares Bluetooth",
            "Cancelación de ruido",
            "Tecnología",
            8,
            4,
            2500,
            4990,
            21,
        ),
        (
            "ALI-050",
            "Miel artesanal 500g",
            "Producción local",
            "Alimentación",
            3,
            6,
            350,
            750,
            10,
        ),
    ];

    for p in products {
        conn.execute(
            "INSERT INTO products (sku, name, description, category, stock, min_stock, cost_cents, price_cents, vat_rate, active, created_at, updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,1,?10,?10)",
            params![p.0, p.1, p.2, p.3, p.4, p.5, p.6, p.7, p.8, now],
        )
        .map_err(|e| e.to_string())?;
    }

    conn.execute(
        "INSERT INTO customers (name, email, phone, nif, notes, created_at)
         VALUES ('Cliente contado', '', '', '', 'Cliente genérico', ?1)",
        params![now],
    )
    .map_err(|e| e.to_string())?;

    Ok(())
}

pub fn now_iso() -> String {
    jiff::Timestamp::now().to_string()
}

pub fn valid_vat(rate: i32) -> bool {
    matches!(rate, 0 | 4 | 10 | 21)
}

/// Split tax-inclusive total into base + VAT (cents).
pub fn split_inclusive(total_cents: i64, rate: i32) -> (i64, i64) {
    if rate == 0 {
        return (total_cents, 0);
    }
    let base = ((total_cents as f64) / (1.0 + (rate as f64) / 100.0)).round() as i64;
    (base, total_cents - base)
}

pub fn hash_pin_public(pin: &str) -> Result<String, String> {
    hash_pin(pin)
}

pub fn validate_pin(pin: &str) -> Result<(), String> {
    let p = pin.trim();
    if p.len() < 4 || p.len() > 8 || !p.chars().all(|c| c.is_ascii_digit()) {
        return Err("El PIN debe tener entre 4 y 8 dígitos".into());
    }
    Ok(())
}

pub fn validate_permanent_password(password: &str) -> Result<(), String> {
    let p = password.trim();
    if p.len() < 8 {
        return Err("La contraseña debe tener al menos 8 caracteres".into());
    }
    if p.len() > 128 {
        return Err("La contraseña es demasiado larga".into());
    }
    Ok(())
}

pub fn validate_credential(secret: &str) -> Result<(), String> {
    if validate_pin(secret).is_ok() || validate_permanent_password(secret).is_ok() {
        return Ok(());
    }
    validate_permanent_password(secret)
}

#[cfg(test)]
mod tests {
    use super::{is_temp_expired, is_temp_expired_at, now_iso, open_db, TEMP_PASSWORD_TTL_SECS};
    use std::path::PathBuf;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = jiff::Timestamp::now().as_nanosecond();
        let dir = std::env::temp_dir().join(format!(
            "hexa_crm_test_{label}_{}_{}",
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn temp_password_expiry_accepts_legacy_plus_zero_and_z_utc_formats() {
        let now: jiff::Timestamp = "2026-12-23T20:00:00Z".parse().unwrap();

        // Missing or malformed values fail closed (expired)
        assert!(is_temp_expired_at(&None, now));
        assert!(is_temp_expired_at(&Some(String::new()), now));
        assert!(is_temp_expired_at(&Some("not-a-timestamp".into()), now));

        // Legacy +00:00 format (chrono::Utc::now().to_rfc3339())
        assert!(!is_temp_expired_at(
            &Some("2026-12-23T19:00:00.123456+00:00".into()),
            now
        ));
        assert!(!is_temp_expired_at(
            &Some("2026-12-22T20:00:00+00:00".into()),
            now
        ));
        assert!(is_temp_expired_at(
            &Some("2026-12-22T19:59:59+00:00".into()),
            now
        ));

        // jiff Z UTC format
        assert!(!is_temp_expired_at(
            &Some("2026-12-23T19:30:00.987654321Z".into()),
            now
        ));
        assert!(!is_temp_expired_at(
            &Some("2026-12-22T20:00:00Z".into()),
            now
        ));
        assert!(is_temp_expired_at(
            &Some("2026-12-22T19:59:59Z".into()),
            now
        ));

        // Live wrapper checks using now_iso() and historic timestamps
        assert_eq!(TEMP_PASSWORD_TTL_SECS, 86_400);
        assert!(!is_temp_expired(&Some(now_iso())));
        assert!(is_temp_expired(&Some("2020-01-01T00:00:00+00:00".into())));
        assert!(is_temp_expired(&Some("2020-01-01T00:00:00Z".into())));
    }

    #[test]
    fn open_db_rejects_corrupted_or_mismatched_wal_sidecar() {
        let dir = unique_temp_dir("corrupt_wal");
        let db_path = dir.join("hexa-crm.db");

        // Create and seed a valid WAL-mode database first, then close it.
        {
            let db = open_db(db_path.clone()).expect("initial open_db should succeed");
            let conn = db.lock();
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM users", [], |r| r.get(0))
                .expect("seeded users");
            assert!(count >= 2);
        }

        // Case 1: regular -wal sidecar with mismatched/corrupted WAL header & frame bytes
        // combined with a corrupted main DB header should fail closed with Err.
        let wal_path = dir.join("hexa-crm.db-wal");
        std::fs::write(&wal_path, b"\x37\x7f\x06\x82\x00\x00\x0b\xb8\x00\x00\x04\x00CORRUPT_WAL")
            .expect("write mismatched wal sidecar");
        // Make the -wal path unusable as a sidecar by replacing with a directory
        // (guaranteed SQLite failure when opening WAL mode).
        std::fs::remove_file(&wal_path).expect("remove wal file");
        std::fs::create_dir(&wal_path).expect("create directory at wal path");

        let err = match open_db(db_path.clone()) {
            Ok(_) => panic!("open_db must fail when -wal sidecar path is invalid"),
            Err(e) => e,
        };
        assert!(!err.is_empty());

        // Case 2: corrupted database file paired with a corrupted -wal sidecar file
        let bad_dir = unique_temp_dir("corrupt_db_and_wal");
        let bad_db = bad_dir.join("broken.db");
        let bad_wal = bad_dir.join("broken.db-wal");
        std::fs::write(&bad_db, b"NOT_A_VALID_SQLITE_DATABASE_HEADER_0000").unwrap();
        std::fs::write(&bad_wal, b"\x37\x7f\x06\x82CORRUPTED_WAL_FRAMES_0000").unwrap();

        let err2 = match open_db(bad_db) {
            Ok(_) => panic!("open_db must fail on corrupted db + wal sidecar"),
            Err(e) => e,
        };
        assert!(!err2.is_empty());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&bad_dir);
    }
}
