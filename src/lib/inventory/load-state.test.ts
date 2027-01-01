import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { render } from "svelte/server";
import InventorySummarySection from "$lib/components/InventorySummarySection.svelte";
import { computeInventorySummary, loadInventorySnapshot } from "./load-state";
import type { InventoryMovement, Product, StockBalance, StockLocation, Supplier, Warehouse } from "$lib/types";

const sampleProduct: Product = {
  id: 1,
  company_id: 1,
  sku: "SKU-01",
  name: "Producto prueba",
  description: "",
  category: "General",
  stock: 5,
  min_stock: 1,
  cost_cents: 500,
  price_cents: 1000,
  vat_rate: 21,
  active: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleSupplier: Supplier = {
  id: 1,
  company_id: 1,
  name: "Proveedor Demo",
  contact: "",
  email: "",
  phone: "",
  ordering_method: "email",
  notes: "",
  active: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleWarehouse: Warehouse = {
  id: 1,
  company_id: 1,
  code: "WH-MAIN",
  name: "Almacén Principal",
  is_default: true,
  active: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleLocation: StockLocation = {
  id: 1,
  company_id: 1,
  warehouse_id: 1,
  code: "LOC-MAIN",
  name: "Ubicación Principal",
  location_type: "warehouse",
  allow_negative_stock: false,
  active: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleBalance: StockBalance = {
  company_id: 1,
  product_id: 1,
  location_id: 1,
  on_hand: 5,
  reserved: 0,
  incoming: 0,
  available: 5,
  updated_at: "2026-01-01T00:00:00Z",
};

const sampleMovement: InventoryMovement = {
  id: 1,
  company_id: 1,
  product_id: 1,
  movement_type: "in",
  reason: "purchase_receive",
  quantity: 5,
  from_location_id: null,
  to_location_id: 1,
  unit_cost_cents: 500,
  is_reversal: false,
  created_at: "2026-01-01T00:00:00Z",
};

describe("inventory load-state", () => {
  it("loads all datasets cleanly when every endpoint succeeds", async () => {
    const snapshot = await loadInventorySnapshot({
      listProducts: async () => [sampleProduct],
      listSuppliers: async () => [sampleSupplier],
      listWarehouses: async () => [sampleWarehouse],
      listStockLocations: async () => [sampleLocation],
      listStockBalances: async () => [sampleBalance],
      listInventoryMovements: async () => [sampleMovement],
    });

    expect(snapshot.loadError).toBeNull();
    expect(snapshot.sectionErrors).toEqual({});
    expect(snapshot.products).toHaveLength(1);
    expect(snapshot.suppliers).toHaveLength(1);
    expect(snapshot.warehouses).toHaveLength(1);
    expect(snapshot.stockLocations).toHaveLength(1);
    expect(snapshot.stockBalances).toHaveLength(1);
    expect(snapshot.inventoryMovements).toHaveLength(1);
  });

  it("surfaces partial backend errors instead of pretending failed sections are empty", async () => {
    const snapshot = await loadInventorySnapshot({
      listProducts: async () => [sampleProduct],
      listSuppliers: async () => {
        throw new Error("Comando no disponible todavía en Cloudflare: list_suppliers");
      },
      listWarehouses: async () => {
        throw new Error("Comando no disponible todavía en Cloudflare: list_warehouses");
      },
      listStockLocations: async () => [sampleLocation],
      listStockBalances: async () => [sampleBalance],
      listInventoryMovements: async () => [],
    });

    expect(snapshot.products).toHaveLength(1);
    expect(snapshot.suppliers).toEqual([]);
    expect(snapshot.warehouses).toEqual([]);
    expect(snapshot.sectionErrors.suppliers).toContain("list_suppliers");
    expect(snapshot.sectionErrors.warehouses).toContain("list_warehouses");
    expect(snapshot.loadError).toContain("Proveedores");
    expect(snapshot.loadError).toContain("Almacenes");
  });

  it("surfaces total failure when every endpoint rejects", async () => {
    const fail = async (): Promise<never> => {
      throw new Error("D1 no disponible");
    };

    const snapshot = await loadInventorySnapshot({
      listProducts: fail,
      listSuppliers: fail,
      listWarehouses: fail,
      listStockLocations: fail,
      listStockBalances: fail,
      listInventoryMovements: fail,
    });

    expect(snapshot.loadError).toBe("No se pudo cargar el inventario: D1 no disponible");
    expect(Object.keys(snapshot.sectionErrors)).toHaveLength(6);
  });

  it("wires loadInventorySnapshot in /inventario/+page.svelte without silent .catch(() => [])", async () => {
    const source = await readFile(new URL("../../routes/inventario/+page.svelte", import.meta.url), "utf8");
    expect(source).toContain("loadInventorySnapshot");
    expect(source).toContain("computeInventorySummary");
    expect(source).not.toContain("listProducts(false).catch(() => [])");
    expect(source).not.toContain("listSuppliers().catch(() => [])");
    expect(source).not.toContain("listWarehouses().catch(() => [])");
    expect(source).toContain('role="alert"');
  });

  it("renders 'No disponible' instead of zeros or 'all clear' when products fail, and restores metrics on retry (#89)", async () => {
    const twoProducts: Product[] = [
      sampleProduct, // stock 5, min_stock 1, cost_cents 500 -> 25.00 EUR
      { ...sampleProduct, id: 2, sku: "SKU-02", name: "Agotado", stock: 0, min_stock: 2, cost_cents: 1000 },
    ];

    const renderSummary = (products: Product[], productsError: string | null) =>
      render(InventorySummarySection, {
        props: {
          summary: computeInventorySummary(products, Boolean(productsError)),
          productsError,
          coverFor: () => ({ display: "—" }),
          onViewMovements: () => {},
          onOpenMovement: () => {},
          onCreateProduct: () => {},
          onViewReorder: () => {},
          onRetry: () => {},
        },
      }).body;

    // 1. Products failure -> 'No disponible' in all 4 KPI cards & both exception lists, never all-clear copy
    const failedSnapshot = await loadInventorySnapshot({
      listProducts: async () => {
        throw new Error("Error D1 en productos");
      },
      listSuppliers: async () => [sampleSupplier],
      listWarehouses: async () => [sampleWarehouse],
      listStockLocations: async () => [sampleLocation],
      listStockBalances: async () => [sampleBalance],
      listInventoryMovements: async () => [sampleMovement],
    });
    expect(failedSnapshot.suppliers).toHaveLength(1);
    const failedHtml = renderSummary(failedSnapshot.products, failedSnapshot.sectionErrors.products ?? null);
    expect(failedHtml.match(/No disponible/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    expect(failedHtml).not.toContain("No hay productos sin existencias en este momento");
    expect(failedHtml).not.toContain("Todos los productos tienen existencias suficientes");
    expect(failedHtml).not.toContain("0 productos activos");

    // 2. Retry succeeds -> recovers 2 products / 5 units / 25,00 € / 1 exception
    const recoveredSnapshot = await loadInventorySnapshot({
      listProducts: async () => twoProducts,
      listSuppliers: async () => [sampleSupplier],
      listWarehouses: async () => [sampleWarehouse],
      listStockLocations: async () => [sampleLocation],
      listStockBalances: async () => [sampleBalance],
      listInventoryMovements: async () => [sampleMovement],
    });
    const recoveredHtml = renderSummary(recoveredSnapshot.products, recoveredSnapshot.sectionErrors.products ?? null);
    expect(recoveredHtml).toContain("2 productos activos");
    expect(recoveredHtml).toContain("1 agotados · 0 en mínimo");
    expect(recoveredHtml).toContain("25,00");
    expect(recoveredHtml).toContain("Productos sin Stock (1)");
    expect(recoveredHtml).toContain("Agotado");

    // 3. Control: genuinely empty store with successful products query shows zeros
    const emptyHtml = renderSummary([], null);
    expect(emptyHtml).toContain("0 productos activos");
    expect(emptyHtml).toContain("0 agotados · 0 en mínimo");
    expect(emptyHtml).toContain("0,00");
    expect(emptyHtml).toContain("No hay productos sin existencias en este momento");

    // 4. Control: only suppliers fail -> product KPI metrics remain intact
    const suppliersFailSnapshot = await loadInventorySnapshot({
      listProducts: async () => twoProducts,
      listSuppliers: async () => {
        throw new Error("Proveedores caído");
      },
      listWarehouses: async () => [sampleWarehouse],
      listStockLocations: async () => [sampleLocation],
      listStockBalances: async () => [sampleBalance],
      listInventoryMovements: async () => [sampleMovement],
    });
    const suppliersFailHtml = renderSummary(
      suppliersFailSnapshot.products,
      suppliersFailSnapshot.sectionErrors.products ?? null,
    );
    expect(suppliersFailHtml).toContain("2 productos activos");
    expect(suppliersFailHtml).toContain("25,00");
    expect(suppliersFailHtml).toContain("Productos sin Stock (1)");
  });
});
