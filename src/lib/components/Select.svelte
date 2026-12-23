<script lang="ts">
  import type { Snippet } from "svelte";
  import { fly } from "svelte/transition";

  export type SelectOption = {
    value: string;
    label: string;
    hint?: string;
    icon?: string;
    disabled?: boolean;
  };

  let {
    label = "",
    value = $bindable(""),
    options = [],
    placeholder = "Seleccionar…",
    required = false,
    disabled = false,
    showSelectedHint = false,
    onvaluechange,
    footer,
    class: className = "",
  }: {
    label?: string;
    value?: string;
    options?: SelectOption[];
    placeholder?: string;
    required?: boolean;
    disabled?: boolean;
    showSelectedHint?: boolean;
    onvaluechange?: (value: string) => void;
    footer?: Snippet<[() => void]>;
    class?: string;
  } = $props();

  let open = $state(false);
  let openUp = $state(false);
  let menuMaxHeight = $state(240);
  let rootEl: HTMLDivElement | undefined = $state();
  let triggerEl: HTMLButtonElement | undefined = $state();

  const selected = $derived(options.find((o) => o.value === value));
  const display = $derived(selected?.label ?? placeholder);

  function updateMenuPlacement() {
    if (!triggerEl || typeof window === "undefined") return;
    const rect = triggerEl.getBoundingClientRect();
    const margin = 12;
    const spaceBelow = Math.max(0, window.innerHeight - rect.bottom - margin);
    const spaceAbove = Math.max(0, rect.top - margin);
    const estimatedHeight = Math.min(240, Math.max(120, options.length * 52 + 12 + (footer ? 56 : 0)));
    openUp = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    menuMaxHeight = Math.max(120, Math.min(240, Math.floor(available || 240)));
  }

  $effect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    updateMenuPlacement();
    const onScrollOrResize = () => updateMenuPlacement();
    window.addEventListener("resize", onScrollOrResize);
    document.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", onScrollOrResize);
      document.removeEventListener("scroll", onScrollOrResize, true);
    };
  });

  function toggle() {
    if (disabled) return;
    if (!open) updateMenuPlacement();
    open = !open;
  }

  function pick(opt: SelectOption) {
    if (opt.disabled) return;
    value = opt.value;
    onvaluechange?.(opt.value);
    open = false;
  }

  function onDocClick(e: MouseEvent) {
    if (!open || !rootEl) return;
    if (!rootEl.contains(e.target as Node)) open = false;
  }

  function onKey(e: KeyboardEvent) {
    if (!open) return;
    if (e.key === "Escape") {
      open = false;
      triggerEl?.focus();
      e.preventDefault();
    }
  }
</script>

<svelte:window onclick={onDocClick} onkeydown={onKey} />

<div class="flex flex-col gap-1.5 text-sm {className}" bind:this={rootEl}>
  {#if label}
    <span class="font-medium text-[var(--color-muted)]">{label}</span>
  {/if}

  <div class="relative">
    <button
      bind:this={triggerEl}
      type="button"
      class="select-trigger field flex w-full items-center justify-between gap-2 text-left {open
        ? 'select-trigger-open'
        : ''} {disabled ? 'opacity-50 pointer-events-none' : ''}"
      aria-haspopup="listbox"
      aria-expanded={open}
      {disabled}
      onclick={(e) => {
        e.stopPropagation();
        toggle();
      }}
    >
      <span
        class="flex min-w-0 items-center gap-2 truncate {selected
          ? 'text-[var(--color-text)]'
          : 'text-[var(--color-muted-dim)]'}"
      >
        {#if selected?.icon}<img src={selected.icon} alt="" class="company-logo-frame h-8 w-8 shrink-0 rounded-lg object-contain" />{/if}
        <span class="min-w-0 truncate">
          <span class="block truncate">{display}</span>
          {#if showSelectedHint && selected?.hint}<small class="block truncate text-[0.58rem] font-bold uppercase tracking-[0.14em] text-[var(--color-muted-dim)]">{selected.hint}</small>{/if}
        </span>
      </span>
      <span
        class="select-chevron shrink-0 text-[var(--color-purple)] transition-transform duration-200 {open
          ? 'rotate-180'
          : ''}"
        aria-hidden="true"
      >
        ▾
      </span>
    </button>

    <!-- Hidden input for form required validation if needed -->
    {#if required}
      <input type="text" class="sr-only" tabindex="-1" {value} {required} readonly aria-hidden="true" />
    {/if}

    {#if open}
      <ul
        class="select-menu absolute left-0 right-0 z-[80] overflow-y-auto py-1 {openUp
          ? 'bottom-full mb-1.5'
          : 'top-full mt-1.5'}"
        style="max-height: {menuMaxHeight}px;"
        data-placement={openUp ? "top" : "bottom"}
        role="listbox"
        transition:fly={{ y: openUp ? 6 : -6, duration: 160 }}
      >
        {#each options as opt}
          <li role="option" aria-selected={opt.value === value}>
            <button
              type="button"
              class="select-option flex w-full items-start gap-2 px-3 py-2.5 text-left text-sm transition {opt.value ===
              value
                ? 'select-option-active'
                : ''} {opt.disabled ? 'opacity-40 pointer-events-none' : ''}"
              disabled={opt.disabled}
              onclick={(e) => {
                e.stopPropagation();
                pick(opt);
              }}
            >
              <span class="min-w-0 flex-1">
                <span class="flex items-center gap-3 font-medium">{#if opt.icon}<img src={opt.icon} alt="" class="company-logo-frame h-10 w-10 shrink-0 rounded-lg object-contain" />{/if}<span>{opt.label}</span></span>
                {#if opt.hint}
                  <span class="mt-0.5 block text-[11px] text-[var(--color-muted-dim)]">{opt.hint}</span>
                {/if}
              </span>
              {#if opt.value === value}
                <span class="text-radiant shrink-0 text-xs">✓</span>
              {/if}
            </button>
          </li>
        {/each}
        {#if options.length === 0}
          <li class="px-3 py-3 text-xs text-[var(--color-muted-dim)]">Sin opciones</li>
        {/if}
        {#if footer}
          <li class="select-footer mt-1 border-t border-[var(--color-border)] pt-1" role="none">
            {@render footer(() => { open = false; })}
          </li>
        {/if}
      </ul>
    {/if}
  </div>
</div>
