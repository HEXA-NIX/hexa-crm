import type { Company, Customer, FiscalProfile, Invoice, InvoiceInput, InvoiceLine, InvoiceLineInput, Product, Sale, SaleLine } from "../types";
import { isVatRate, splitInclusive } from "../vat";

export type ManualInvoiceLineDraft = {
  product_id: string;
  description: string;
  quantity: string | number;
  unit_price: string | number;
  vat_rate: string | number;
};

/** Extract the VAT-exclusive base unit price in integer cents from a VAT-inclusive PVP. */
export function productBaseUnitCents(priceCents: number, vatRate: number): number {
  const rounded = Math.round(Number(priceCents));
  if (!Number.isFinite(rounded) || rounded < 0) return 0;
  return isVatRate(vatRate) ? splitInclusive(rounded, vatRate).baseCents : rounded;
}

/** Build a manual invoice editor line from a catalog product (converting PVP to VAT-exclusive base). */
export function manualLineFromProduct(
  product: Pick<Product, "id" | "name" | "price_cents" | "vat_rate">,
): ManualInvoiceLineDraft {
  return {
    product_id: String(product.id),
    description: product.name,
    quantity: "1",
    unit_price: String(productBaseUnitCents(product.price_cents, product.vat_rate) / 100),
    vat_rate: String(product.vat_rate),
  };
}

/** Build a manual invoice editor line from a saved invoice/draft line (already VAT-exclusive). */
export function manualLineFromInvoiceLine(
  line: Pick<InvoiceLine, "description" | "quantity" | "unit_price_cents" | "vat_rate">,
): ManualInvoiceLineDraft {
  return {
    product_id: "",
    description: line.description,
    quantity: String(line.quantity),
    unit_price: String(line.unit_price_cents / 100),
    vat_rate: String(line.vat_rate),
  };
}

/** Compute base, VAT and total cents for a single manual invoice line (unit_price_cents is VAT-exclusive). */
export function manualInvoiceLineTotals(line: {
  quantity: number;
  unit_price_cents: number;
  vat_rate: number;
}): { base_cents: number; vat_cents: number; total_cents: number } {
  const quantity = Number(line.quantity);
  const unitPriceCents = Math.round(Number(line.unit_price_cents));
  const vatRate = Number(line.vat_rate);
  if (
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    !Number.isFinite(unitPriceCents) ||
    unitPriceCents < 0 ||
    !Number.isFinite(vatRate)
  ) {
    return { base_cents: 0, vat_cents: 0, total_cents: 0 };
  }
  const base_cents = Math.round(quantity * unitPriceCents);
  const vat_cents = Math.round((base_cents * vatRate) / 100);
  return { base_cents, vat_cents, total_cents: base_cents + vat_cents };
}

/** Compute aggregate preview totals (cents) for manual invoice lines. */
export function manualInvoiceTotals(
  lines: Array<{ quantity: number; unit_price_cents: number; vat_rate: number }>,
): { base: number; vat: number; total: number } {
  let base = 0;
  let vat = 0;
  let total = 0;
  for (const line of lines) {
    const lineTotals = manualInvoiceLineTotals(line);
    base += lineTotals.base_cents;
    vat += lineTotals.vat_cents;
    total += lineTotals.total_cents;
  }
  return { base, vat, total };
}

export function buildManualInvoice(input: {
  id: number;
  company: Company;
  customer?: Customer | null;
  lines: InvoiceLineInput[];
  invoice: InvoiceInput;
  created_by: number;
  number: string;
  issued_at?: string;
  profile?: FiscalProfile | null;
}): Invoice {
  const kind = input.invoice.kind ?? "complete";
  if (kind === "rectifying") throw new Error("Una factura manual no puede ser rectificativa");
  if (kind === "complete" && input.invoice.status !== "draft" && !input.customer?.nif?.trim()) throw new Error("Una factura completa necesita el NIF del cliente");
  if (!input.lines.length) throw new Error("La factura debe tener al menos una línea");
  const lines = input.lines.map((line) => {
    const quantity = Number(line.quantity);
    const unit_price_cents = Math.round(Number(line.unit_price_cents));
    const vat_rate = Number(line.vat_rate);
    if (!line.description?.trim() || !Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unit_price_cents) || unit_price_cents < 0 || !isVatRate(vat_rate)) {
      throw new Error("Revisa las líneas, cantidades, importes e IVA de la factura");
    }
    const { base_cents, vat_cents, total_cents } = manualInvoiceLineTotals({ quantity, unit_price_cents, vat_rate });
    return { description: line.description.trim(), quantity, unit_price_cents, vat_rate, base_cents, vat_cents, total_cents };
  });
  const base_cents = lines.reduce((sum, line) => sum + line.base_cents, 0);
  const vat_cents = lines.reduce((sum, line) => sum + line.vat_cents, 0);
  const irpf_rate = Math.max(0, Math.min(100, Number(input.invoice.irpf_rate ?? (input.profile?.irpf_enabled ? input.profile.default_irpf_rate : 0))));
  const irpf_cents = Math.round(base_cents * irpf_rate / 100);
  const issued_at = input.issued_at ?? new Date().toISOString();
  return {
    id: input.id, company_id: input.company.id, sale_id: null, series: (input.invoice.series ?? input.profile?.invoice_series ?? "F").trim().toUpperCase() || "F", number: input.number,
    kind, status: input.invoice.status === "draft" ? "draft" : "issued", issued_at, operation_date: input.invoice.operation_date || issued_at.slice(0, 10), due_at: input.invoice.due_at ?? null,
    seller_legal_name: input.company.legal_name, seller_nif: input.company.nif, seller_trade_name: input.company.trade_name,
    customer_id: input.customer?.id && input.customer.id > 0 ? input.customer.id : null, customer_name: input.customer?.name || input.invoice.customer_name?.trim() || "Cliente contado",
    customer_nif: input.customer?.nif || input.invoice.customer_nif?.trim() || "", customer_email: input.customer?.email || input.invoice.customer_email?.trim() || "", lines,
    base_cents, vat_cents, irpf_rate, irpf_cents, total_cents: base_cents + vat_cents - irpf_cents, paid_cents: 0, payment_status: "pending",
    notes: input.invoice.notes?.trim() ?? "", created_by: input.created_by, created_at: issued_at, updated_at: issued_at,
  };
}

export function buildInvoiceFromSale(input: {
  id: number;
  company: Company;
  customer?: Customer | null;
  sale: Sale;
  lines: SaleLine[];
  invoice: InvoiceInput;
  created_by: number;
  number: string;
  issued_at?: string;
  profile?: FiscalProfile | null;
}): Invoice {
  const kind = input.invoice.kind ?? "complete";
  if (kind === "complete" && input.invoice.status !== "draft" && !input.customer?.nif?.trim()) {
    throw new Error("Una factura completa necesita el NIF del cliente");
  }
  const series = (input.invoice.series ?? input.profile?.invoice_series ?? "F").trim().toUpperCase() || "F";
  const lines = input.lines.map((line) => ({
    description: line.product_name || `Producto ${line.product_id}`,
    quantity: line.qty,
    unit_price_cents: line.unit_price_cents,
    vat_rate: line.vat_rate,
    base_cents: line.line_base_cents,
    vat_cents: line.line_vat_cents,
    total_cents: line.line_total_cents,
  }));
  const base_cents = lines.reduce((sum, line) => sum + line.base_cents, 0);
  const vat_cents = lines.reduce((sum, line) => sum + line.vat_cents, 0);
  const irpf_rate = Math.max(0, Math.min(100, Number(input.invoice.irpf_rate ?? (input.profile?.irpf_enabled ? input.profile.default_irpf_rate : 0))));
  const irpf_cents = Math.round(base_cents * irpf_rate / 100);
  const issued_at = input.issued_at ?? new Date().toISOString();
  return {
    id: input.id,
    company_id: input.company.id,
    sale_id: input.sale.id,
    series,
    number: input.number,
    kind,
    status: input.invoice.status === "draft" ? "draft" : "issued",
    issued_at,
    operation_date: input.invoice.operation_date || input.sale.sold_at.slice(0, 10),
    due_at: input.invoice.due_at ?? null,
    seller_legal_name: input.company.legal_name,
    seller_nif: input.company.nif,
    seller_trade_name: input.company.trade_name,
    customer_id: input.customer?.id ?? null,
    customer_name: input.customer?.name ?? "Cliente contado",
    customer_nif: input.customer?.nif ?? "",
    customer_email: input.customer?.email ?? "",
    lines,
    base_cents,
    vat_cents,
    irpf_rate,
    irpf_cents,
    total_cents: base_cents + vat_cents - irpf_cents,
    paid_cents: 0,
    payment_status: "pending",
    notes: input.invoice.notes?.trim() ?? "",
    created_by: input.created_by,
    created_at: issued_at,
    updated_at: issued_at,
  };
}

export function buildRectifyingInvoice(input: {
  id: number;
  base: Invoice;
  number: string;
  created_by: number;
  issued_at?: string;
  notes?: string;
}): Invoice {
  const issued_at = input.issued_at ?? new Date().toISOString();
  const lines = input.base.lines.map((line) => ({ ...line, base_cents: -Math.abs(line.base_cents), vat_cents: -Math.abs(line.vat_cents), total_cents: -Math.abs(line.total_cents) }));
  const base_cents = -Math.abs(input.base.base_cents);
  const vat_cents = -Math.abs(input.base.vat_cents);
  const irpf_cents = -Math.abs(input.base.irpf_cents);
  return {
    ...input.base,
    id: input.id,
    sale_id: input.base.sale_id,
    rectifies_invoice_id: input.base.id,
    number: input.number,
    kind: "rectifying",
    status: "issued",
    issued_at,
    operation_date: input.base.operation_date,
    due_at: null,
    lines,
    base_cents,
    vat_cents,
    irpf_cents,
    total_cents: base_cents + vat_cents - irpf_cents,
    paid_cents: 0,
    payment_status: "pending",
    notes: input.notes?.trim() || `Rectifica ${input.base.series}-${input.base.number}`,
    created_by: input.created_by,
    created_at: issued_at,
    updated_at: issued_at,
  };
}
