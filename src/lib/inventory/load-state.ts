import type {
  InventoryMovement,
  Product,
  StockBalance,
  StockLocation,
  Supplier,
  Warehouse,
} from "$lib/types";

export type InventorySectionKey =
  | "products"
  | "suppliers"
  | "warehouses"
  | "stockLocations"
  | "stockBalances"
  | "inventoryMovements";

export type InventoryLoaders = {
  listProducts: () => Promise<Product[]>;
  listSuppliers: () => Promise<Supplier[]>;
  listWarehouses: () => Promise<Warehouse[]>;
  listStockLocations: () => Promise<StockLocation[]>;
  listStockBalances: () => Promise<StockBalance[]>;
  listInventoryMovements: () => Promise<InventoryMovement[]>;
};

export type InventorySnapshot = {
  products: Product[];
  suppliers: Supplier[];
  warehouses: Warehouse[];
  stockLocations: StockLocation[];
  stockBalances: StockBalance[];
  inventoryMovements: InventoryMovement[];
  sectionErrors: Partial<Record<InventorySectionKey, string>>;
  loadError: string | null;
};

const SECTION_LABELS: Record<InventorySectionKey, string> = {
  products: "Productos",
  suppliers: "Proveedores",
  warehouses: "Almacenes",
  stockLocations: "Ubicaciones",
  stockBalances: "Saldos",
  inventoryMovements: "Movimientos",
};

function errorText(reason: unknown): string {
  if (reason instanceof Error && reason.message.trim()) return reason.message.trim();
  if (typeof reason === "string" && reason.trim()) return reason.trim();
  return "No disponible";
}

/**
 * Loads all inventory datasets concurrently without swallowing failures into
 * empty arrays. Failed sections return empty slices alongside explicit error
 * messages so the UI never presents a failed backend query as an empty store.
 */
export async function loadInventorySnapshot(loaders: InventoryLoaders): Promise<InventorySnapshot> {
  const [
    productsRes,
    suppliersRes,
    warehousesRes,
    locationsRes,
    balancesRes,
    movementsRes,
  ] = await Promise.allSettled([
    loaders.listProducts(),
    loaders.listSuppliers(),
    loaders.listWarehouses(),
    loaders.listStockLocations(),
    loaders.listStockBalances(),
    loaders.listInventoryMovements(),
  ]);

  const sectionErrors: Partial<Record<InventorySectionKey, string>> = {};
  const failedLabels: string[] = [];

  const unwrap = <T,>(res: PromiseSettledResult<T[]>, key: InventorySectionKey): T[] => {
    if (res.status === "fulfilled") return Array.isArray(res.value) ? res.value : [];
    const msg = errorText(res.reason);
    sectionErrors[key] = msg;
    failedLabels.push(SECTION_LABELS[key]);
    return [];
  };

  const products = unwrap(productsRes, "products");
  const suppliers = unwrap(suppliersRes, "suppliers");
  const warehouses = unwrap(warehousesRes, "warehouses");
  const stockLocations = unwrap(locationsRes, "stockLocations");
  const stockBalances = unwrap(balancesRes, "stockBalances");
  const inventoryMovements = unwrap(movementsRes, "inventoryMovements");

  let loadError: string | null = null;
  if (failedLabels.length > 0) {
    const firstError = Object.values(sectionErrors)[0] ?? "No disponible";
    loadError =
      failedLabels.length === 6
        ? `No se pudo cargar el inventario: ${firstError}`
        : `No se pudieron cargar algunas secciones (${failedLabels.join(", ")}): ${firstError}`;
  }

  return {
    products,
    suppliers,
    warehouses,
    stockLocations,
    stockBalances,
    inventoryMovements,
    sectionErrors,
    loadError,
  };
}
