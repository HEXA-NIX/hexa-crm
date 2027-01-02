import { describe, expect, it } from "vitest";
import {
  buildInvoiceFromSale,
  buildManualInvoice,
  manualInvoiceTotals,
  manualLineFromInvoiceLine,
  manualLineFromProduct,
  productBaseUnitCents,
} from "./invoice";

describe("facturas emitidas", () => {
  it("calcula IVA, IRPF y total desde una venta", () => {
    const invoice = buildInvoiceFromSale({
      id: 1,
      company: { id: 1, code: "SHOP", legal_name: "Empresa S.L.", trade_name: "Empresa", nif: "B12345678", kind: "generic", active: true, created_at: "2026-08-01" },
      customer: { id: 2, company_id: 1, name: "Cliente", email: "cliente@example.com", phone: "", nif: "12345678Z", notes: "", created_at: "2026-08-01" },
      sale: { id: 4, company_id: 1, customer_id: 2, number: "T-00004", sold_at: "2026-08-01", subtotal_cents: 10000, vat_cents: 2100, total_cents: 12100, notes: "", status: "completed" },
      lines: [{ id: 1, sale_id: 4, product_id: 1, product_name: "Servicio", qty: 1, unit_price_cents: 10000, vat_rate: 21, line_base_cents: 10000, line_vat_cents: 2100, line_total_cents: 12100 }],
      invoice: { sale_id: 4, irpf_rate: 15 },
      created_by: 1,
      number: "2026-00001",
    });
    expect(invoice.base_cents).toBe(10000);
    expect(invoice.vat_cents).toBe(2100);
    expect(invoice.irpf_cents).toBe(1500);
    expect(invoice.total_cents).toBe(10600);
  });

  it("calcula líneas e impuestos en una factura manual", () => {
    const invoice = buildManualInvoice({
      id: 2,
      company: { id: 1, code: "SHOP", legal_name: "Empresa S.L.", trade_name: "Empresa", nif: "B12345678", kind: "generic", active: true, created_at: "2026-08-01" },
      customer: { id: 3, company_id: 1, name: "Cliente", email: "", phone: "", nif: "12345678Z", notes: "", created_at: "2026-08-01" },
      lines: [{ description: "Consultoría", quantity: 2, unit_price_cents: 1250, vat_rate: 21 }],
      invoice: { kind: "complete", irpf_rate: 15 },
      created_by: 1,
      number: "2026-00002",
    });
    expect(invoice.sale_id).toBeNull();
    expect(invoice.base_cents).toBe(2500);
    expect(invoice.vat_cents).toBe(525);
    expect(invoice.irpf_cents).toBe(375);
    expect(invoice.total_cents).toBe(2650);
  });

  it("extrae la base sin IVA del PVP del catálogo y mantiene la semántica base en líneas manuales y borradores", () => {
    expect(productBaseUnitCents(12100, 21)).toBe(10000);
    expect(productBaseUnitCents(1100, 10)).toBe(1000);
    expect(productBaseUnitCents(1040, 4)).toBe(1000);
    expect(productBaseUnitCents(500, 0)).toBe(500);
    expect(productBaseUnitCents(-100, 21)).toBe(0);

    const company = { id: 1, code: "SHOP", legal_name: "Empresa S.L.", trade_name: "Empresa", nif: "B12345678", kind: "generic" as const, active: true, created_at: "2026-08-01" };
    const customer = { id: 3, company_id: 1, name: "Cliente", email: "", phone: "", nif: "12345678Z", notes: "", created_at: "2026-08-01" };

    // Producto de catálogo a 121,00 € PVP con IVA 21 % -> base 100,00 €, IVA 21,00 €, total 121,00 €
    const catalogLine = manualLineFromProduct({ id: 9, name: "Producto PVP 121 €", price_cents: 12100, vat_rate: 21 });
    expect(catalogLine.unit_price).toBe("100");
    const previewFromCatalog = manualInvoiceTotals([
      {
        quantity: Number(catalogLine.quantity),
        unit_price_cents: Math.round(Number(catalogLine.unit_price) * 100),
        vat_rate: Number(catalogLine.vat_rate),
      },
    ]);
    expect(previewFromCatalog).toEqual({ base: 10000, vat: 2100, total: 12100 });

    // Guardar como borrador y reabrirlo preserva la base de 100,00 € sin volver a dividir por 1,21
    const draft = buildManualInvoice({
      id: 3,
      company,
      customer,
      lines: [
        {
          description: catalogLine.description,
          quantity: Number(catalogLine.quantity),
          unit_price_cents: Math.round(Number(catalogLine.unit_price) * 100),
          vat_rate: 21,
        },
      ],
      invoice: { kind: "complete", status: "draft" },
      created_by: 1,
      number: "2026-00003",
    });
    expect(draft.base_cents).toBe(10000);
    expect(draft.vat_cents).toBe(2100);
    expect(draft.total_cents).toBe(12100);

    const reopenedLine = manualLineFromInvoiceLine(draft.lines[0]);
    expect(reopenedLine.unit_price).toBe("100");
    expect(
      manualInvoiceTotals([
        {
          quantity: Number(reopenedLine.quantity),
          unit_price_cents: Math.round(Number(reopenedLine.unit_price) * 100),
          vat_rate: Number(reopenedLine.vat_rate),
        },
      ]),
    ).toEqual({ base: 10000, vat: 2100, total: 12100 });

    // Línea personalizada de base 100,00 € + IVA 21 % -> base 100,00 €, IVA 21,00 €, total 121,00 €
    const customInvoice = buildManualInvoice({
      id: 4,
      company,
      customer,
      lines: [{ description: "Servicio personalizado", quantity: 1, unit_price_cents: 10000, vat_rate: 21 }],
      invoice: { kind: "complete" },
      created_by: 1,
      number: "2026-00004",
    });
    expect(customInvoice.base_cents).toBe(10000);
    expect(customInvoice.vat_cents).toBe(2100);
    expect(customInvoice.total_cents).toBe(12100);
  });
});
