use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Product {
    pub id: i64,
    pub sku: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub stock: i64,
    pub min_stock: i64,
    pub cost_cents: i64,
    pub price_cents: i64,
    pub vat_rate: i32,
    pub supplier_name: String,
    pub supplier_contact: String,
    pub supplier_email: String,
    pub supplier_phone: String,
    pub fulfillment_mode: String,
    pub stock_location: String,
    pub condition_code: String,
    pub publication_status: Option<String>,
    pub sales_policy: Option<String>,
    pub supplier_source_status: Option<String>,
    pub supply_status: Option<String>,
    pub supplier_last_verified_at: Option<String>,
    pub availability_eta: Option<String>,
    pub active: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProductInput {
    pub id: Option<i64>,
    pub sku: String,
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
    pub stock: Option<i64>,
    pub min_stock: Option<i64>,
    pub cost_cents: i64,
    pub price_cents: i64,
    pub vat_rate: i32,
    pub supplier_name: Option<String>,
    pub supplier_contact: Option<String>,
    pub supplier_email: Option<String>,
    pub supplier_phone: Option<String>,
    pub fulfillment_mode: Option<String>,
    pub stock_location: Option<String>,
    pub condition_code: Option<String>,
    pub publication_status: Option<String>,
    pub sales_policy: Option<String>,
    pub supplier_source_status: Option<String>,
    pub supply_status: Option<String>,
    pub supplier_last_verified_at: Option<String>,
    pub availability_eta: Option<String>,
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Customer {
    pub id: i64,
    pub name: String,
    pub email: String,
    pub phone: String,
    pub nif: String,
    pub notes: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomerInput {
    pub id: Option<i64>,
    pub name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub nif: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaleLineInput {
    pub product_id: i64,
    pub qty: i64,
    pub unit_price_cents: Option<i64>,
    pub discount_cents: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReturnLineInput {
    pub line_id: i64,
    pub qty: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaleLine {
    pub id: i64,
    pub sale_id: i64,
    pub product_id: i64,
    pub product_name: Option<String>,
    pub qty: i64,
    pub unit_price_cents: i64,
    pub vat_rate: i32,
    pub line_base_cents: i64,
    pub line_vat_cents: i64,
    pub line_total_cents: i64,
    #[serde(default)]
    pub returned_qty: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sale {
    pub id: i64,
    pub customer_id: Option<i64>,
    pub customer_name: Option<String>,
    pub number: String,
    pub sold_at: String,
    pub subtotal_cents: i64,
    pub vat_cents: i64,
    pub total_cents: i64,
    pub notes: String,
    pub status: String,
    #[serde(default)]
    pub refunded_cents: i64,
    pub lines: Option<Vec<SaleLine>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CashMovement {
    pub id: i64,
    pub kind: String,
    pub amount_cents: i64,
    pub category: String,
    pub description: String,
    pub sale_id: Option<i64>,
    pub occurred_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CashInput {
    pub kind: String,
    pub amount_cents: i64,
    pub category: String,
    pub description: Option<String>,
    pub occurred_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VatBucket {
    pub vat_rate: i32,
    pub base_cents: i64,
    pub vat_cents: i64,
    pub total_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VatSummary {
    pub from: String,
    pub to: String,
    pub buckets: Vec<VatBucket>,
    pub base_cents: i64,
    pub vat_cents: i64,
    pub total_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DashboardStats {
    pub sales_today_cents: i64,
    pub sales_month_cents: i64,
    pub sales_today_count: i64,
    pub sales_month_count: i64,
    pub cash_balance_cents: i64,
    pub low_stock: Vec<Product>,
    pub vat_month_cents: i64,
    pub base_month_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub shop_name: String,
    pub ollama_model: String,
    pub ollama_url: String,
    pub default_vat: i32,
    pub idle_timeout_minutes: i32,
    pub last_backup_at: Option<String>,
    pub monthly_economic_goals: std::collections::HashMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiChatResult {
    pub reply: String,
    pub model: String,
    pub offline: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OllamaHealth {
    pub ok: bool,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthUser {
    pub id: i64,
    pub username: String,
    pub display_name: String,
    pub phone: String,
    pub avatar_data_url: String,
    pub role: String,
    pub active: bool,
    pub created_at: String,
    pub must_change_password: bool,
    pub temp_password_issued_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserInput {
    pub id: Option<i64>,
    pub username: String,
    pub display_name: String,
    pub phone: Option<String>,
    pub avatar_data_url: Option<String>,
    pub role: String,
    pub pin: Option<String>,
    pub active: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateUserResult {
    pub user: AuthUser,
    pub temporary_password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoginResult {
    pub user: AuthUser,
    pub token: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Warehouse {
    pub id: i64,
    pub company_id: i64,
    pub code: String,
    pub name: String,
    pub address: Option<String>,
    pub is_default: Option<bool>,
    pub active: bool,
    pub created_at: String,
    pub updated_at: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StockLocation {
    pub id: i64,
    pub company_id: i64,
    pub warehouse_id: Option<i64>,
    pub code: String,
    pub name: String,
    pub location_type: String,
    pub allow_negative_stock: bool,
    pub active: bool,
    pub created_at: String,
    pub updated_at: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StockBalance {
    pub id: Option<i64>,
    pub company_id: i64,
    pub product_id: i64,
    pub location_id: i64,
    pub location_name: Option<String>,
    pub warehouse_id: Option<i64>,
    pub on_hand: i64,
    pub reserved: i64,
    pub available: i64,
    pub incoming: i64,
    pub min_stock: Option<i64>,
    pub max_stock: Option<i64>,
    pub updated_at: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InventoryMovement {
    pub id: i64,
    pub company_id: i64,
    pub product_id: i64,
    pub product_sku: Option<String>,
    pub product_name: Option<String>,
    pub movement_type: String,
    pub reason: String,
    pub quantity: i64,
    pub from_location_id: Option<i64>,
    pub to_location_id: Option<i64>,
    pub from_location_name: Option<String>,
    pub to_location_name: Option<String>,
    pub unit_cost_cents: Option<i64>,
    pub reference_type: Option<String>,
    pub reference_id: Option<String>,
    pub reversed_movement_id: Option<i64>,
    pub is_reversal: Option<bool>,
    pub notes: Option<String>,
    pub created_by: Option<i64>,
    pub created_by_name: Option<String>,
    pub created_at: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateInventoryMovementInput {
    pub company_id: Option<i64>,
    pub product_id: i64,
    pub movement_type: String,
    pub reason: String,
    pub quantity: i64,
    pub from_location_id: Option<i64>,
    pub to_location_id: Option<i64>,
    pub unit_cost_cents: Option<i64>,
    pub reference_type: Option<String>,
    pub reference_id: Option<String>,
    pub reversed_movement_id: Option<i64>,
    pub notes: Option<String>,
    pub allow_negative_stock: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::{ProductInput, Settings};
    use serde_json::Value;

    #[test]
    fn serde_json_rejects_deeply_nested_and_malformed_payloads_and_handles_non_ascii_keys() {
        // Deeply nested JSON arrays/objects beyond serde_json default recursion limit (128)
        // must fail cleanly without stack overflow (Issue #93 / RUSTSEC-2026-0649/0650/0659).
        let deep_array = format!("{}{}", "[".repeat(256), "]".repeat(256));
        assert!(serde_json::from_str::<Value>(&deep_array).is_err());

        let deep_obj = format!("{}1{}", "{\"k\":".repeat(256), "}".repeat(256));
        assert!(serde_json::from_str::<Value>(&deep_obj).is_err());

        // Malformed / truncated / trailing-garbage payloads must return Err.
        assert!(serde_json::from_str::<Value>("{\"café\": [1, 2,").is_err());
        assert!(serde_json::from_str::<Value>("{\"añejo\": \"valor\"} trailing").is_err());

        // Non-ASCII UTF-8 keys and values deserialize accurately into typed structs and Value.
        let non_ascii_settings = r#"{
            "shop_name": "Tienda Ñoño · Café €",
            "ollama_model": "qwen3.5:4b",
            "ollama_url": "http://127.0.0.1:11434",
            "default_vat": 21,
            "idle_timeout_minutes": 15,
            "last_backup_at": null,
            "monthly_economic_goals": {
                "2026-12·campaña_ñ": 150000,
                "日本語キー": 42000
            }
        }"#;
        let parsed: Settings =
            serde_json::from_str(non_ascii_settings).expect("valid non-ASCII settings JSON");
        assert_eq!(parsed.shop_name, "Tienda Ñoño · Café €");
        assert_eq!(
            parsed.monthly_economic_goals.get("2026-12·campaña_ñ"),
            Some(&150000)
        );
        assert_eq!(
            parsed.monthly_economic_goals.get("日本語キー"),
            Some(&42000)
        );

        let product_json = r#"{
            "sku": "CAF-Ñ-01",
            "name": "Café arábica €",
            "cost_cents": 450,
            "price_cents": 990,
            "vat_rate": 10
        }"#;
        let prod: ProductInput =
            serde_json::from_str(product_json).expect("valid non-ASCII product input");
        assert_eq!(prod.sku, "CAF-Ñ-01");
        assert_eq!(prod.name, "Café arábica €");
    }
}
