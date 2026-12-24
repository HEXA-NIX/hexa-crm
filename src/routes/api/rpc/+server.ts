import { json, type RequestHandler } from "@sveltejs/kit";
import { postgresApi, initDb } from "$lib/api/postgres-db";

// La base se inicializa con la primera petición. No debe abrir PostgreSQL al
// importar el módulo durante SSR/build: el frontend local puede compilar sin DB.
let dbInitialized = false;
let dbInitPromise: Promise<void> | null = null;

function ensureDbInitialized(): Promise<void> {
  if (dbInitialized) return Promise.resolve();
  if (!dbInitPromise) {
    dbInitPromise = initDb()
      .then(() => {
        dbInitialized = true;
        console.log("[PostgreSQL] Base de datos inicializada y migrada.");
      })
      .catch((err) => {
        dbInitPromise = null;
        throw err;
      });
  }
  return dbInitPromise;
}

export const POST: RequestHandler = async ({ request, url }) => {
  try {
    const requestOrigin = url?.origin ?? new URL(request.url).origin;
    // Asegurar que la DB esté lista dentro del try para devolver error JSON legible si falla la conexión.
    if (!dbInitialized) {
      await ensureDbInitialized();
    }

    const { cmd, args } = (await request.json()) as { cmd?: string; args?: Record<string, any> };
    const authHeader = request.headers.get("Authorization");
    let token: string | null = null;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      token = authHeader.substring(7);
    } else if (args && typeof args === "object" && "token" in args) {
      token = args.token as string | null;
    }

    if (!cmd) {
      return json({ error: "Comando ausente" }, { status: 400 });
    }

    await postgresApi.assert_rpc_access(String(cmd), token);

    let result: any;

    switch (cmd) {
      case "public_meta":
        result = await postgresApi.public_meta();
        break;
      case "login":
        result = await postgresApi.login(args?.username as string, (args?.password as string) || (args?.pin as string));
        break;
      case "logout":
        result = await postgresApi.logout(token);
        break;
      case "session_me":
        result = await postgresApi.session_me(token);
        break;
      case "whatsapp_status":
        result = await postgresApi.whatsapp_status(token);
        break;
      case "whatsapp_available_links":
        result = await postgresApi.whatsapp_available_links(token);
        break;
      case "whatsapp_use_shared_link":
        result = await postgresApi.whatsapp_use_shared_link(Number(args?.source_company_id), token);
        break;
      case "whatsapp_login_qr":
        result = await postgresApi.whatsapp_login_qr(token);
        break;
      case "whatsapp_logout":
        result = await postgresApi.whatsapp_logout(token);
        break;
      case "whatsapp_send":
        result = await postgresApi.whatsapp_send(String(args?.phone ?? ""), String(args?.message ?? ""), !!args?.confirmed, token);
        break;
      case "list_companies":
        result = await postgresApi.list_companies(token, !!args?.include_all);
        break;
      case "get_active_company":
        result = await postgresApi.get_active_company(token);
        break;
      case "set_active_company":
        result = await postgresApi.set_active_company(args?.company_id as number, token);
        break;
      case "update_company_profile":
        result = await postgresApi.update_company_profile(args?.input ?? {}, token);
        break;
      case "create_company":
        result = await postgresApi.create_company(args?.input ?? {}, token);
        break;
      case "billing_by_company":
        result = await postgresApi.billing_by_company(token);
        break;
      case "group_financial_summary":
        result = await postgresApi.group_financial_summary(token);
        break;
      case "list_plugins":
        result = await postgresApi.list_plugins(token);
        break;
      case "update_plugin":
        result = await postgresApi.update_plugin(
          args?.plugin_key,
          !!args?.enabled,
          args?.config,
          token,
          args?.secret_action as any,
          args?.secret as any,
        );
        break;
      case "test_plugin":
        result = await postgresApi.test_plugin(args?.plugin_key, token);
        break;
      case "list_plugin_tools":
        result = await postgresApi.list_plugin_tools(args?.plugin_key, token);
        break;
      case "call_plugin_tool":
        result = await postgresApi.call_plugin_tool(
          args?.plugin_key,
          String(args?.tool_name ?? ""),
          args?.arguments ?? {},
          !!args?.confirmed,
          token,
        );
        break;
      case "list_plugin_logs":
        result = await postgresApi.list_plugin_logs(
          args?.plugin_key,
          (args?.limit as number) ?? 20,
          token,
        );
        break;
      case "list_users":
        result = await postgresApi.list_users(token);
        break;
      case "list_employees":
        result = await postgresApi.list_employees(token);
        break;
      case "upsert_employee":
        result = await postgresApi.upsert_employee(args?.input, token);
        break;
      case "list_payrolls":
        result = await postgresApi.list_payrolls(args?.employee_id == null ? null : Number(args.employee_id), token);
        break;
      case "upsert_payroll":
        result = await postgresApi.upsert_payroll(args?.input, token);
        break;
      case "upsert_user":
        result = await postgresApi.upsert_user(args?.input, token);
        break;
      case "change_own_pin":
        result = await postgresApi.change_own_pin(args?.current_pin as string, args?.new_pin as string, token);
        break;
      case "complete_forced_password_change":
        result = await postgresApi.complete_forced_password_change(args?.current_password as string, args?.new_password as string, token);
        break;
      case "portal_list_projects": result = await postgresApi.portal_list_projects(token); break;
      case "portal_get_project": result = await postgresApi.portal_get_project(String(args?.reference ?? ""), token); break;
      case "portal_create_request": result = await postgresApi.portal_create_request(String(args?.reference ?? ""), args?.input ?? {}, token); break;
      case "portal_add_request_message": result = await postgresApi.portal_add_request_message(String(args?.reference ?? ""), String(args?.request_id ?? ""), String(args?.text ?? ""), token); break;
      case "portal_validate_task": result = await postgresApi.portal_validate_task(String(args?.reference ?? ""), Number(args?.task_id), args?.decision === "approved" ? "approved" : "changes_requested", String(args?.message ?? ""), token); break;
      case "list_products":
        result = await postgresApi.list_products(!!args?.active_only, token);
        break;
      case "upsert_product":
        result = await postgresApi.upsert_product(args?.input, token);
        break;
      case "list_suppliers":
        result = await postgresApi.list_suppliers(token);
        break;
      case "upsert_supplier":
        result = await postgresApi.upsert_supplier(args?.input, token);
        break;
      case "adjust_stock":
        result = await postgresApi.adjust_stock(args?.product_id as number, args?.delta as number, args?.reason as string, token);
        break;
      case "list_customers":
        result = await postgresApi.list_customers(token, args?.company_id == null ? null : Number(args.company_id));
        break;
      case "upsert_customer":
        result = await postgresApi.upsert_customer(args?.input, token);
        break;
      case "create_sale":
        result = await postgresApi.create_sale(args?.lines, args?.customer_id, args?.notes, token);
        break;
      case "list_sales":
        result = await postgresApi.list_sales(token);
        break;
      case "get_sale":
        result = await postgresApi.get_sale(args?.id as number, token);
        break;
      case "cancel_sale":
        result = await postgresApi.cancel_sale(args?.id as number, token);
        break;
      case "return_sale_lines":
        result = await postgresApi.return_sale_lines(
          args?.id as number,
          (args?.lines as { line_id: number; qty: number }[]) ?? [],
          token,
        );
        break;
      case "list_cash_movements":
        result = await postgresApi.list_cash_movements(token);
        break;
      case "create_cash_movement":
        result = await postgresApi.create_cash_movement(args?.input, token);
        break;
      case "sync_project_grant_income":
        result = await postgresApi.sync_project_grant_income(args?.input, token);
        break;
      case "sync_company_financing_income":
        result = await postgresApi.sync_company_financing_income(args?.input, token);
        break;
      case "list_expense_documents": result = await postgresApi.list_expense_documents(token); break;
      case "upsert_expense_document": result = await postgresApi.upsert_expense_document(args?.input, token); break;
      case "reanalyze_expense_document": result = await postgresApi.reanalyze_expense_document(Number(args?.id), token); break;
      case "approve_expense_document": result = await postgresApi.approve_expense_document(Number(args?.id), token); break;
      case "list_invoices": result = await postgresApi.list_invoices(token); break;
      case "issue_invoice": result = await postgresApi.issue_invoice(args?.input, token); break;
      case "cancel_invoice": result = await postgresApi.cancel_invoice(Number(args?.id), token); break;
      case "list_budgets": result = await postgresApi.list_budgets(token); break;
      case "get_budget": result = await postgresApi.get_budget(Number(args?.id), token); break;
      case "upsert_budget": result = await postgresApi.upsert_budget(args?.input, token); break;
      case "update_budget_status": result = await postgresApi.update_budget_status(Number(args?.id), args?.status, token); break;
      case "convert_budget_to_invoice": result = await postgresApi.convert_budget_to_invoice(Number(args?.id), token); break;
      case "reopen_invoiced_budget": result = await postgresApi.reopen_invoiced_budget(Number(args?.id), token); break;
      case "delete_budget": result = await postgresApi.delete_budget(Number(args?.id), token); break;
      case "list_invoice_payments": result = await postgresApi.list_invoice_payments(Number(args?.invoice_id), token); break;
      case "add_invoice_payment": result = await postgresApi.add_invoice_payment(args?.input, token); break;
      case "list_expense_payments": result = await postgresApi.list_expense_payments(Number(args?.expense_id), token); break;
      case "add_expense_payment": result = await postgresApi.add_expense_payment(args?.input, token); break;
      case "list_verifactu_records": result = await postgresApi.list_verifactu_records(token); break;
      case "verify_verifactu_chain": result = await postgresApi.verify_verifactu_chain(token); break;
      case "sync_whatsapp_expense": result = await postgresApi.sync_whatsapp_expense(token, args?.kind); break;
      case "get_cash_balance":
        result = await postgresApi.get_cash_balance(token);
        break;
      case "vat_summary":
        result = await postgresApi.vat_summary(args?.from as string, args?.to as string, token);
        break;
      case "list_fiscal_profiles":
        result = await postgresApi.list_fiscal_profiles(token);
        break;
      case "upsert_fiscal_profile":
        result = await postgresApi.upsert_fiscal_profile(args?.input, token);
        break;
      case "model303_draft":
        result = await postgresApi.model303_draft(args?.from as string, args?.to as string, token);
        break;
      case "dashboard_stats":
        result = await postgresApi.dashboard_stats(token);
        break;
      case "get_settings":
        result = await postgresApi.get_settings(token);
        break;
      case "update_settings":
        result = await postgresApi.update_settings(args?.partial, token);
        break;
      case "upload_project_file":
        result = await postgresApi.upload_project_file(args?.input, token);
        break;
      case "ai_chat":
        result = await postgresApi.ai_chat(args?.messages, token, requestOrigin);
        break;
      case "ollama_health":
        result = await postgresApi.ollama_health(token, requestOrigin);
        break;
      case "reset_demo":
        result = await postgresApi.reset_demo(token);
        break;
      case "export_backup":
        result = await postgresApi.export_backup(token);
        break;
      case "pre_migration_backup":
        result = await postgresApi.pre_migration_backup(String(args?.reason ?? "manual"), token);
        break;
      case "restore_backup":
        result = await postgresApi.restore_backup(args?.raw, token);
        break;
      case "list_work_items":
        result = await postgresApi.listWorkItems(args?.filters, token);
        break;
      case "upsert_work_item":
        result = await postgresApi.upsertWorkItem(args?.input, token);
        break;
      case "submit_task_for_client_validation":
        result = await postgresApi.submit_task_for_client_validation(Number(args?.task_id), token);
        break;
      case "archive_work_item":
        result = await postgresApi.archiveWorkItem(args?.id as number, token);
        break;
      case "list_work_projects":
        result = await postgresApi.list_work_projects(args?.status_filter as string | undefined, token);
        break;
      case "get_work_project":
        result = await postgresApi.get_work_project(
          (args?.reference ?? args?.id) as number | string,
          token,
        );
        break;
      case "upsert_work_project":
        result = await postgresApi.upsert_work_project(args?.input, token);
        break;
      case "archive_work_project":
        result = await postgresApi.archive_work_project(args?.id as number, token);
        break;
      case "delete_project_work_items":
        result = await postgresApi.delete_project_work_items(
          args?.project_id as number,
          Array.isArray(args?.item_ids) ? args.item_ids.map(Number) : undefined,
          token,
        );
        break;
      case "list_work_categories":
        result = await postgresApi.list_work_categories(token);
        break;
      case "upsert_work_category":
        result = await postgresApi.upsert_work_category(args?.input, token);
        break;
      case "rename_work_category":
        result = await postgresApi.upsert_work_category(args, token);
        break;
      case "merge_work_category":
      case "merge_work_categories":
        result = await postgresApi.merge_work_categories(
          ((args?.source_category_id ?? args?.sourceId ?? args?.source_id) as number),
          ((args?.target_category_id ?? args?.targetId ?? args?.target_id) as number),
          token
        );
        break;
      case "archive_work_category":
        result = await postgresApi.archive_work_category(args?.id as number, token);
        break;
      case "list_work_members":
        result = await postgresApi.list_work_members(token);
        break;
      case "capture_dashboard_alert":
        result = await postgresApi.capture_dashboard_alert(args?.input, token);
        break;
      case "list_warehouses":
        result = await postgresApi.list_warehouses(token);
        break;
      case "list_stock_locations":
        result = await postgresApi.list_stock_locations(args?.warehouse_id as number | undefined, token);
        break;
      case "list_stock_balances":
        result = await postgresApi.list_stock_balances(args?.filters, token);
        break;
      case "list_inventory_movements":
        result = await postgresApi.list_inventory_movements(args?.filters, token);
        break;
      case "create_inventory_movement":
        result = await postgresApi.create_inventory_movement(args?.input, token);
        break;
      case "reverse_inventory_movement":
        result = await postgresApi.reverse_inventory_movement(args?.movement_id as number, args?.reason as string | undefined, token);
        break;
      default:
        return json({ error: `Comando no soportado: ${cmd}` }, { status: 400 });
    }

    // SvelteKit serializes `undefined` as an empty response.  The browser
    // client expects JSON for every RPC call (including void commands such as
    // logout), so always return a small acknowledgement for those commands.
    return json(result === undefined ? { ok: true } : result);
  } catch (error: any) {
    console.error(`Error en rpc endpoint [POST]:`, error);
    const code = error?.code || error?.errors?.[0]?.code;
    let message = error?.message || String(error) || "Error interno del servidor";
    const isConnectionError = code === "ECONNREFUSED" || /ECONNREFUSED/i.test(message);
    if (isConnectionError) {
      message =
        "No hay conexión a PostgreSQL. Arranca el contenedor `nix-c-postgres`, revisa DATABASE_URL en .env o inicia en modo local con VITE_CRM_MODE=local.";
    } else if (!message || message === "Error" || message.includes("AggregateError")) {
      message = `Error de base de datos${code ? ` (${code})` : ""}. Revisa el servidor y DATABASE_URL.`;
    }
    return json({ error: message }, { status: isConnectionError ? 503 : 500 });
  }
};
