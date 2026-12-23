use crate::commands::auth::require_session;
use crate::commands::settings::settings_from_conn;
use crate::db::Db;
use crate::models::{AiChatResult, AiMessage, OllamaHealth};
use serde_json::{json, Value};
use tauri::State;

#[tauri::command]
pub fn ollama_health(db: State<'_, Db>, token: Option<String>) -> Result<OllamaHealth, String> {
    let conn = db.lock();
    require_session(&conn, &token)?;
    let settings = settings_from_conn(&conn);
    drop(conn);

    let url = format!("{}/api/tags", settings.ollama_url.trim_end_matches('/'));
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .build()
        .map_err(|e| e.to_string())?;
    match client.get(&url).send() {
        Ok(res) if res.status().is_success() => {
            let data: Value = res.json().unwrap_or(json!({}));
            let models = data
                .get("models")
                .and_then(|m| m.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            Ok(OllamaHealth { ok: true, models })
        }
        _ => Ok(OllamaHealth {
            ok: false,
            models: vec![],
        }),
    }
}

fn local_date_context(now: &jiff::Zoned) -> Result<(String, String, String), String> {
    let today = now.strftime("%Y-%m-%d").to_string();
    let yesterday = now
        .yesterday()
        .map_err(|e| e.to_string())?
        .strftime("%Y-%m-%d")
        .to_string();
    let month = now.strftime("%Y-%m").to_string();
    Ok((today, yesterday, month))
}

#[tauri::command]
pub fn ai_chat(
    db: State<'_, Db>,
    messages: Vec<AiMessage>,
    token: Option<String>,
) -> Result<AiChatResult, String> {
    let conn = db.lock();
    require_session(&conn, &token)?;
    let settings = settings_from_conn(&conn);

    let now = jiff::Zoned::now();
    let (today, yesterday, month) = local_date_context(&now)?;

    // Only completed sales count toward business totals (cancelled tickets excluded).
    let sales_today: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(total_cents),0) FROM sales WHERE substr(sold_at,1,10)=?1 AND status='completed'",
            rusqlite::params![today],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let tickets_today: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sales WHERE substr(sold_at,1,10)=?1 AND status='completed'",
            rusqlite::params![today],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let sales_yesterday: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(total_cents),0) FROM sales WHERE substr(sold_at,1,10)=?1 AND status='completed'",
            rusqlite::params![yesterday],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let tickets_yesterday: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sales WHERE substr(sold_at,1,10)=?1 AND status='completed'",
            rusqlite::params![yesterday],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let sales_month: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(total_cents),0) FROM sales WHERE substr(sold_at,1,7)=?1 AND status='completed'",
            rusqlite::params![month],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let tickets_month: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sales WHERE substr(sold_at,1,7)=?1 AND status='completed'",
            rusqlite::params![month],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let cash: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(CASE WHEN kind='expense' THEN -ABS(amount_cents) ELSE ABS(amount_cents) END),0) FROM cash_movements",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    let vat_month: i64 = conn
        .query_row(
            "SELECT COALESCE(SUM(vat_cents),0) FROM sales WHERE substr(sold_at,1,7)=?1 AND status='completed'",
            rusqlite::params![month],
            |r| r.get(0),
        )
        .unwrap_or(0);

    let products: Vec<Value> = {
        let mut stmt = conn
            .prepare(
                "SELECT name, stock, price_cents, vat_rate FROM products WHERE active=1 ORDER BY stock ASC LIMIT 20",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<Value> = stmt
            .query_map([], |r| {
                Ok(json!({
                    "name": r.get::<_, String>(0)?,
                    "stock": r.get::<_, i64>(1)?,
                    "pvp": format!("{:.2}", r.get::<_, i64>(2)? as f64 / 100.0),
                    "iva": r.get::<_, i32>(3)?,
                }))
            })
            .map_err(|e| e.to_string())?
            .filter_map(|r| r.ok())
            .collect();
        rows
    };

    let low: Vec<String> = products
        .iter()
        .filter_map(|p| {
            let stock = p.get("stock")?.as_i64()?;
            let name = p.get("name")?.as_str()?;
            Some(format!("{name} ({stock})"))
        })
        .take(8)
        .collect();

    let context = json!({
        "tienda": settings.shop_name,
        "fecha_hoy": today,
        "ventas_hoy_eur": format!("{:.2}", sales_today as f64 / 100.0),
        "tickets_hoy": tickets_today,
        "ventas_ayer_eur": format!("{:.2}", sales_yesterday as f64 / 100.0),
        "tickets_ayer": tickets_yesterday,
        "ventas_mes_eur": format!("{:.2}", sales_month as f64 / 100.0),
        "tickets_mes": tickets_month,
        "caja_eur": format!("{:.2}", cash as f64 / 100.0),
        "iva_mes_eur": format!("{:.2}", vat_month as f64 / 100.0),
        "productos_muestra": products,
        "stock_muestra": low,
    });

    drop(conn);

    let system = format!(
        "Eres el asistente de la tienda \"{}\" en España. Responde en español, breve y práctico. \
Precios en EUR con IVA incluido. Contexto actual (JSON compacto): {}. \
No inventes datos fuera del contexto. Si falta info, dilo.",
        settings.shop_name, context
    );

    let mut payload_msgs = vec![json!({"role": "system", "content": system})];
    for m in messages {
        payload_msgs.push(json!({"role": m.role, "content": m.content}));
    }

    let url = format!("{}/api/chat", settings.ollama_url.trim_end_matches('/'));
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()
        .map_err(|e| e.to_string())?;

    // think:false — qwen3.5 and other reasoning models otherwise fill
    // message.thinking and leave message.content empty under low num_predict.
    match client
        .post(&url)
        .json(&json!({
            "model": settings.ollama_model,
            "stream": false,
            "think": false,
            "messages": payload_msgs,
            "options": { "temperature": 0.4, "num_predict": 512 }
        }))
        .send()
    {
        Ok(res) if res.status().is_success() => {
            let data: Value = res.json().map_err(|e| e.to_string())?;
            if let Some(err) = data.get("error").and_then(|e| e.as_str()) {
                return Ok(AiChatResult {
                    reply: format!("Error de Ollama: {err}"),
                    model: settings.ollama_model,
                    offline: Some(true),
                });
            }
            let reply = extract_ollama_reply(&data);
            let model = data
                .get("model")
                .and_then(|m| m.as_str())
                .unwrap_or(&settings.ollama_model)
                .to_string();
            Ok(AiChatResult {
                reply,
                model,
                offline: Some(false),
            })
        }
        Ok(res) => {
            let status = res.status();
            let body = res.text().unwrap_or_default();
            let snippet: String = body.chars().take(200).collect();
            Ok(AiChatResult {
                reply: format!(
                    "Error de Ollama (HTTP {status}){}. Comprueba el modelo en Ajustes.",
                    if snippet.is_empty() {
                        String::new()
                    } else {
                        format!(": {snippet}")
                    }
                ),
                model: settings.ollama_model,
                offline: Some(true),
            })
        }
        Err(_) => Ok(AiChatResult {
            reply: "No puedo conectar con Ollama. Comprueba que `ollama serve` está activo y el modelo está instalado. La app sigue funcionando sin IA.".into(),
            model: settings.ollama_model,
            offline: Some(true),
        }),
    }
}

fn extract_ollama_reply(data: &Value) -> String {
    let content = data
        .pointer("/message/content")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .trim();
    if !content.is_empty() {
        return content.to_string();
    }
    let thinking = data
        .pointer("/message/thinking")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .trim();
    if !thinking.is_empty() {
        if let Some(last) = thinking.lines().map(str::trim).rfind(|l| !l.is_empty()) {
            if last.len() < 500 && !last.to_lowercase().starts_with("thinking") {
                return last.to_string();
            }
        }
        return "El modelo solo generó razonamiento interno sin respuesta final. Prueba de nuevo o cambia de modelo en Ajustes.".into();
    }
    "Sin respuesta del modelo.".into()
}

#[cfg(test)]
mod tests {
    use super::local_date_context;

    #[test]
    fn computes_yesterday_calendar_day_across_dst_and_month_boundaries() {
        // Spring-forward in Europe/Madrid (2026-03-29 had 23 hours; 24h subtraction from
        // 2026-03-30 00:30+02:00 would skip 2026-03-29, whereas Zoned::yesterday preserves it).
        let after_spring: jiff::Zoned = "2026-03-30T00:30:00+02:00[Europe/Madrid]"
            .parse()
            .unwrap();
        assert_eq!(
            local_date_context(&after_spring).unwrap(),
            (
                "2026-03-30".to_string(),
                "2026-03-29".to_string(),
                "2026-03".to_string()
            )
        );

        // Fall-back in Europe/Madrid (2026-10-25 had 25 hours; 24h subtraction from
        // 2026-10-25 23:30+01:00 would stay on 2026-10-25, whereas Zoned::yesterday returns 2026-10-24).
        let on_fall_back: jiff::Zoned = "2026-10-25T23:30:00+01:00[Europe/Madrid]"
            .parse()
            .unwrap();
        assert_eq!(
            local_date_context(&on_fall_back).unwrap(),
            (
                "2026-10-25".to_string(),
                "2026-10-24".to_string(),
                "2026-10".to_string()
            )
        );

        // Year boundary
        let new_year: jiff::Zoned = "2026-01-01T00:15:00+01:00[Europe/Madrid]"
            .parse()
            .unwrap();
        assert_eq!(
            local_date_context(&new_year).unwrap(),
            (
                "2026-01-01".to_string(),
                "2025-12-31".to_string(),
                "2026-01".to_string()
            )
        );
    }
}
