import { beforeEach, describe, expect, it } from "vitest";
import { browserApi, __resetBrowserStoreForTests } from "./browser-store";
import { manualLineFromInvoiceLine, manualLineFromProduct } from "../invoicing/invoice";

describe("ciclo de facturas emitidas", () => {
  beforeEach(() => __resetBrowserStoreForTests());

  it("emite, cobra parcialmente y crea un abono rectificativo", async () => {
    const { token } = await browserApi.login("admin", "1234");
    const customer = browserApi.upsert_customer({ name: "Cliente fiscal", nif: "12345678Z" }, token);
    const product = browserApi.list_products(true, token)[0];
    const sale = browserApi.create_sale([{ product_id: product.id, qty: 1 }], customer.id, "venta test", token);
    const invoice = browserApi.issue_invoice({ sale_id: sale.id, operation_date: "2026-08-06", due_at: "2026-09-06" }, token);
    expect(invoice.payment_status).toBe("pending");
    await browserApi.add_invoice_payment({ invoice_id: invoice.id, amount_cents: Math.floor(invoice.total_cents / 2), method: "card" }, token);
    expect(browserApi.list_invoices(token)[0].payment_status).toBe("partial");
    const credit = browserApi.issue_invoice({ rectifies_invoice_id: invoice.id, kind: "rectifying" }, token);
    expect(credit.kind).toBe("rectifying");
    expect(credit.total_cents).toBe(-invoice.total_cents);
  });

  it("genera registros VERI*FACTU encadenados en el entorno de pruebas", async () => {
    const { token } = await browserApi.login("admin", "1234");
    await browserApi.upsert_fiscal_profile({ verifactu_mode: "test", verifactu_producer_nif: "B00000000" }, token);
    const product = browserApi.list_products(true, token)[0];
    const sale = browserApi.create_sale([{ product_id: product.id, qty: 1 }], null, "venta verifactu", token);
    const invoice = browserApi.issue_invoice({ sale_id: sale.id, kind: "simplified" }, token);
    expect(browserApi.list_verifactu_records(token)).toHaveLength(1);
    expect(browserApi.verify_verifactu_chain(token)).toEqual({ ok: true });
    browserApi.cancel_invoice(invoice.id, token);
    expect(browserApi.list_verifactu_records(token)).toHaveLength(2);
    expect(browserApi.verify_verifactu_chain(token)).toEqual({ ok: true });
  });

  it("permite emitir una factura manual sin venta", async () => {
    const { token } = await browserApi.login("admin", "1234");
    const invoice = browserApi.issue_invoice({ kind: "simplified", customer_name: "Cliente directo", lines: [{ description: "Servicio profesional", quantity: 2, unit_price_cents: 1000, vat_rate: 21 }] }, token);
    expect(invoice.sale_id).toBeNull();
    expect(invoice.customer_name).toBe("Cliente directo");
    expect(invoice.base_cents).toBe(2000);
    expect(invoice.vat_cents).toBe(420);
    expect(invoice.total_cents).toBe(2420);
  });

  it("usa la serie configurada en el perfil fiscal si no se envía una serie", async () => {
    const { token } = await browserApi.login("admin", "1234");
    await browserApi.upsert_fiscal_profile({ invoice_series: "S" }, token);
    const invoice = browserApi.issue_invoice({ kind: "simplified", lines: [{ description: "Servicio", quantity: 1, unit_price_cents: 500, vat_rate: 21 }] }, token);
    expect(invoice.series).toBe("S");
  });

  it("desglosa el PVP del catálogo al crear borrador y conserva la base al reabrir y emitir", async () => {
    const { token } = await browserApi.login("admin", "1234");
    const product = browserApi.upsert_product({
      sku: "CAT-121",
      name: "Producto PVP 121",
      price_cents: 12100,
      cost_cents: 5000,
      stock: 10,
      min_stock: 1,
      vat_rate: 21,
      active: true,
    }, token);
    const catalogLine = manualLineFromProduct(product);
    const draft = browserApi.issue_invoice({
      status: "draft",
      kind: "simplified",
      lines: [
        {
          description: catalogLine.description,
          quantity: Number(catalogLine.quantity),
          unit_price_cents: Math.round(Number(catalogLine.unit_price) * 100),
          vat_rate: 21,
        },
      ],
    }, token);
    expect(draft.base_cents).toBe(10000);
    expect(draft.vat_cents).toBe(2100);
    expect(draft.total_cents).toBe(12100);

    const reopened = manualLineFromInvoiceLine(draft.lines[0]);
    const issued = browserApi.issue_invoice({
      draft_id: draft.id,
      status: "issued",
      kind: "simplified",
      lines: [
        {
          description: reopened.description,
          quantity: Number(reopened.quantity),
          unit_price_cents: Math.round(Number(reopened.unit_price) * 100),
          vat_rate: 21,
        },
        { description: "Línea personalizada base", quantity: 1, unit_price_cents: 10000, vat_rate: 21 },
      ],
    }, token);
    expect(issued.base_cents).toBe(20000);
    expect(issued.vat_cents).toBe(4200);
    expect(issued.total_cents).toBe(24200);
  });
});
