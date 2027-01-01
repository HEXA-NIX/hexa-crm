<script lang="ts">
  import type { Product } from "$lib/types";
  import type { InventorySummary } from "$lib/inventory/load-state";
  import { formatEUR } from "$lib/money";
  import Badge from "$lib/components/Badge.svelte";
  import Button from "$lib/components/Button.svelte";
  import Card from "$lib/components/Card.svelte";
  import KpiCard from "$lib/components/KpiCard.svelte";

  let {
    summary,
    productsError = null,
    coverFor,
    onViewMovements,
    onOpenMovement,
    onCreateProduct,
    onViewReorder,
    onRetry,
  }: {
    summary: InventorySummary;
    productsError?: string | null;
    coverFor: (p: Product) => { display: string };
    onViewMovements: () => void;
    onOpenMovement: (p?: Product) => void;
    onCreateProduct: () => void;
    onViewReorder: () => void;
    onRetry?: () => void;
  } = $props();

  const unavailableHint = $derived(
    productsError ? `No disponible: ${productsError}` : "No disponible por error al cargar productos",
  );
</script>

<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4 mb-6">
  <KpiCard
    label="Catálogo Total"
    value={summary.unavailable ? "No disponible" : String(summary.totalCatalog)}
    hint={summary.unavailable ? unavailableHint : `${summary.activeCount} productos activos`}
    icon="📦"
    accent="cyan"
    valueTone={summary.unavailable ? "danger" : "default"}
  />
  <KpiCard
    label="Unidades en Stock"
    value={summary.unavailable ? "No disponible" : String(summary.totalStockUnits)}
    hint={summary.unavailable ? unavailableHint : "Sumatorio de existencias"}
    icon="📊"
    accent="emerald"
    valueTone={summary.unavailable ? "danger" : "default"}
  />
  <KpiCard
    label="Stock Bajo / Crítico"
    value={summary.unavailable ? "No disponible" : String(summary.exceptionsCount)}
    hint={
      summary.unavailable
        ? unavailableHint
        : `${summary.outOfStockProducts.length} agotados · ${summary.lowStockProducts.length} en mínimo`
    }
    icon="⚠️"
    accent={
      summary.unavailable
        ? "amber"
        : summary.outOfStockProducts.length > 0
          ? "rose"
          : summary.lowStockProducts.length > 0
            ? "amber"
            : "emerald"
    }
    valueTone={summary.unavailable ? "danger" : "default"}
  />
  <KpiCard
    label="Valoración Inventario"
    value={summary.unavailable ? "No disponible" : formatEUR(summary.totalValuationCents)}
    hint={summary.unavailable ? unavailableHint : "Valor total a coste"}
    icon="💎"
    accent="violet"
    valueTone={summary.unavailable ? "danger" : "default"}
  />
</div>

<!-- Quick Action Buttons Bar -->
<div class="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--color-border-soft)] bg-white/[0.02] p-4">
  <div>
    <h3 class="font-semibold text-[var(--color-text)]">Acciones Rápidas</h3>
    <p class="text-xs text-[var(--color-muted-dim)]">Registra entradas, salidas o crea nuevos productos de forma inmediata.</p>
  </div>
  <div class="flex flex-wrap gap-2">
    <Button variant="secondary" onclick={onViewMovements}>Ver auditoría de movimientos</Button>
    <Button variant="secondary" onclick={() => onOpenMovement()}>+ Movimiento / Ajuste</Button>
    <Button onclick={onCreateProduct}>+ Nuevo producto</Button>
  </div>
</div>

<!-- Out of Stock & Low Stock Exception Lists -->
<div class="grid gap-6 lg:grid-cols-2 mb-6">
  <!-- Out of Stock -->
  <Card lift={false} class="p-0 overflow-hidden">
    <div class="flex items-center justify-between border-b border-[var(--color-border-soft)] p-4">
      <div class="flex items-center gap-2">
        <Badge tone="danger">Agotado</Badge>
        <h3 class="font-semibold text-[var(--color-text)]">
          Productos sin Stock {summary.unavailable ? "(No disponible)" : `(${summary.outOfStockProducts.length})`}
        </h3>
      </div>
      {#if !summary.unavailable && summary.outOfStockProducts.length > 0}
        <span class="text-xs text-rose-300 font-medium">Urgente reponer</span>
      {/if}
    </div>
    {#if summary.unavailable}
      <div class="p-6 text-center text-sm text-rose-200">
        <p>No disponible: no se pudieron consultar los productos.</p>
        {#if onRetry}
          <Button variant="secondary" class="mt-3 text-xs" onclick={onRetry}>Reintentar</Button>
        {/if}
      </div>
    {:else if summary.outOfStockProducts.length === 0}
      <div class="p-6 text-center text-sm text-[var(--color-muted-dim)]">
        ✨ No hay productos sin existencias en este momento.
      </div>
    {:else}
      <div class="overflow-x-auto">
        <table class="w-full text-left text-sm">
          <thead class="border-b border-[var(--color-border-soft)] text-[11px] uppercase text-[var(--color-muted-dim)]">
            <tr>
              <th class="px-4 py-2">Producto</th>
              <th class="px-4 py-2">Categoría</th>
              <th class="px-4 py-2 text-right">Acción</th>
            </tr>
          </thead>
          <tbody>
            {#each summary.outOfStockProducts.slice(0, 8) as p (p.id)}
              <tr class="border-b border-[var(--color-border-soft)] hover:bg-[var(--color-purple-mist)]">
                <td class="px-4 py-2.5">
                  <p class="font-medium text-[var(--color-text)]">{p.name}</p>
                  <p class="text-xs text-[var(--color-muted-dim)]">{p.sku}</p>
                </td>
                <td class="px-4 py-2.5 text-xs text-[var(--color-muted)]">{p.category || "—"}</td>
                <td class="px-4 py-2.5 text-right">
                  <Button variant="secondary" class="!px-2 !py-1 text-xs" onclick={() => onOpenMovement(p)}>
                    + Entrada
                  </Button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </Card>

  <!-- Low Stock -->
  <Card lift={false} class="p-0 overflow-hidden">
    <div class="flex items-center justify-between border-b border-[var(--color-border-soft)] p-4">
      <div class="flex items-center gap-2">
        <Badge tone="warn">Bajo Mínimo</Badge>
        <h3 class="font-semibold text-[var(--color-text)]">
          Stock Bajo Mínimo {summary.unavailable ? "(No disponible)" : `(${summary.lowStockProducts.length})`}
        </h3>
      </div>
      {#if !summary.unavailable && summary.lowStockProducts.length > 0}
        <Button variant="ghost" class="!py-0.5 text-xs" onclick={onViewReorder}>
          Ver reposición ➔
        </Button>
      {/if}
    </div>
    {#if summary.unavailable}
      <div class="p-6 text-center text-sm text-rose-200">
        <p>No disponible: no se pudieron consultar los productos.</p>
        {#if onRetry}
          <Button variant="secondary" class="mt-3 text-xs" onclick={onRetry}>Reintentar</Button>
        {/if}
      </div>
    {:else if summary.lowStockProducts.length === 0}
      <div class="p-6 text-center text-sm text-[var(--color-muted-dim)]">
        👍 Todos los productos tienen existencias suficientes.
      </div>
    {:else}
      <div class="overflow-x-auto">
        <table class="w-full text-left text-sm">
          <thead class="border-b border-[var(--color-border-soft)] text-[11px] uppercase text-[var(--color-muted-dim)]">
            <tr>
              <th class="px-4 py-2">Producto</th>
              <th class="px-4 py-2">Stock / Mín</th>
              <th class="px-4 py-2">Cobertura</th>
              <th class="px-4 py-2 text-right">Acción</th>
            </tr>
          </thead>
          <tbody>
            {#each summary.lowStockProducts.slice(0, 8) as p (p.id)}
              {const cover = $derived(coverFor(p))}
              <tr class="border-b border-[var(--color-border-soft)] hover:bg-[var(--color-purple-mist)]">
                <td class="px-4 py-2.5">
                  <p class="font-medium text-[var(--color-text)]">{p.name}</p>
                  <p class="text-xs text-[var(--color-muted-dim)]">{p.sku}</p>
                </td>
                <td class="px-4 py-2.5 tabular text-xs">
                  <span class="text-amber-300 font-semibold">{p.stock}</span>
                  <span class="text-[var(--color-muted-dim)]">/ {p.min_stock}</span>
                </td>
                <td class="px-4 py-2.5 text-xs tabular text-[var(--color-muted)]">{cover.display}</td>
                <td class="px-4 py-2.5 text-right">
                  <Button variant="secondary" class="!px-2 !py-1 text-xs" onclick={() => onOpenMovement(p)}>
                    + Ajustar
                  </Button>
                </td>
              </tr>
            {/each}
          </tbody>
        </table>
      </div>
    {/if}
  </Card>
</div>
