<script lang="ts">
  import "../app.css";
  import { onMount, type Component } from "svelte";
  import Sidebar from "$lib/components/Sidebar.svelte";
  import Toast from "$lib/components/Toast.svelte";
  import ConfirmDialogHost from "$lib/components/ConfirmDialogHost.svelte";
  import Button from "$lib/components/Button.svelte";
  import Select from "$lib/components/Select.svelte";
  import CreateCompanyModal from "$lib/components/CreateCompanyModal.svelte";
  import LoginScreen from "$lib/components/LoginScreen.svelte";
  import MarketingLanding from "$lib/components/MarketingLanding.svelte";
  import ForcePasswordChange from "$lib/components/ForcePasswordChange.svelte";
  import OnboardingWizard from "$lib/components/OnboardingWizard.svelte";
  import Logo from "$lib/components/Logo.svelte";
  import { openAiChat } from "$lib/stores/ui";
  import {
    session,
    clearSession,
    setSession,
    setActiveCompanyLocal,
    setCompaniesLocal,
    markSessionReady,
    mustChangePassword,
    activeCompany,
    isAdmin,
    idleTimeoutMinutes,
    setIdleTimeoutMinutes,
  } from "$lib/stores/session";
  import { idleTimeoutMs } from "$lib/auth/idle-timeout";
  import { api, WEB_DATA_MODE } from "$lib/api/client";
  import { configureRemoteOperator } from "$lib/api/client";
  import { page } from "$app/state";
  import { showToast } from "$lib/stores/ui";
  import { isOnboardingDone } from "$lib/onboarding/state";
  import { PRODUCT_DISPLAY_NAME } from "$lib/product";
  import { initTheme, theme, toggleTheme } from "$lib/stores/theme";

  let { children } = $props();
  let mobileNavOpen = $state(false);
  let showLogin = $state(false);
  let switchingCompany = $state(false);
  let masterExpanded = $state(false);
  let masterMenuOpen = $state(false);
  let masterOwnCompanies = $state<import("$lib/types").Company[]>([]);
  let createCompanyOpen = $state(false);
  let showOnboarding = $state(false);
  // El chat (y marked) no forma parte del camino login → TPV.
  let AiDrawer = $state<Component | null>(null);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const MASTER_COMPANY_VIEW_KEY = "hexa-crm-master-all-companies";

  const titles: Record<string, { title: string; subtitle: string }> = {
    "/": {
      title: "Dashboard",
      subtitle: "Vista general de tu tienda en tiempo real",
    },
    "/trabajo": {
      title: "Trabajo",
      subtitle: "Bandeja de tareas, incidencias e hitos",
    },
    "/proyectos": {
      title: "Proyectos",
      subtitle: "Gestión de proyectos y carteras de trabajo",
    },
    "/roadmap": {
      title: "Roadmap",
      subtitle: "Prioridades y fechas de los proyectos",
    },
    "/inventario": {
      title: "Inventario",
      subtitle: "Productos, stock y alertas",
    },
    "/ventas": {
      title: "Ventas",
      subtitle: "TPV ligero y historial de tickets",
    },
    "/caja": {
      title: "Caja y presupuesto",
      subtitle: "Saldo, ingresos y gastos",
    },
    "/financiacion": {
      title: "Financiación",
      subtitle: "Subvenciones, inversores y préstamos de la empresa",
    },
    "/gastos": {
      title: "Facturas recibidas",
      subtitle: "Facturas recibidas, adjuntos y revisión de gastos",
    },
    "/facturas": {
      title: "Facturas emitidas",
      subtitle: "Ventas facturadas, series y documentos para clientes",
    },
    "/presupuestos": {
      title: "Presupuestos",
      subtitle: "Propuestas comerciales, aprobación y facturación",
    },
    "/servicios": {
      title: "Servicios",
      subtitle: "Catálogo de servicios y tarifas",
    },
    "/clientes": {
      title: "Clientes",
      subtitle: "Relaciones y datos de contacto",
    },
    "/personal": {
      title: "Personal",
      subtitle: "Empleados, documentación y nóminas",
    },
    "/impuestos": {
      title: "Impuestos (IVA ES)",
      subtitle: "Libro IVA simplificado — control interno",
    },
    "/ajustes": {
      title: "Ajustes",
      subtitle: "Empresa, usuarios e integraciones",
    },
  };

  function resolveSectionKey(path: string): string {
    if (titles[path]) return path;
    const prefix = Object.keys(titles).find((key) => key !== "/" && path.startsWith(`${key}/`));
    return prefix ?? "/";
  }

  function metaFor(path: string) {
    return titles[resolveSectionKey(path)] ?? { title: PRODUCT_DISPLAY_NAME, subtitle: "" };
  }

  function sectionNumberFor(path: string): string {
    const key = resolveSectionKey(path);
    const index = Object.keys(titles).indexOf(key);
    return String(index >= 0 ? index + 1 : 1).padStart(2, "0");
  }

  const canEnter = $derived(
    $session.ready && !!$session.token && !!$session.user
  );

  // Close mobile nav on route change
  $effect(() => {
    void page.url.pathname;
    mobileNavOpen = false;
  });

  onMount(async () => {
    initTheme();
    const token = $session.token;
    if (!token) {
      clearSession();
      markSessionReady();
      return;
    }
    try {
      configureRemoteOperator($session.remote);
      const me = await api.sessionMe();
      if (me) {
        if (me.role === "cliente") {
          setSession(me, token, { companies: [], activeCompanyId: null, remote: $session.remote });
          if (!page.url.pathname.startsWith("/portal") && typeof window !== "undefined") {
            window.location.replace("/portal");
          }
          return;
        }
        let companies = $session.companies;
        let activeCompanyId = $session.activeCompanyId;
        try {
          companies = await api.listCompanies(false);
          masterOwnCompanies = companies;
          if (me.is_master && sessionStorage.getItem(MASTER_COMPANY_VIEW_KEY) === "1") {
            companies = await api.listCompanies(true);
            masterExpanded = true;
          }
          const active = await api.getActiveCompany();
          activeCompanyId = active?.id ?? companies[0]?.id ?? null;
        } catch {
          /* company API optional on older backends */
        }
        setSession(me, token, { companies, activeCompanyId, remote: $session.remote });
        try {
          const settings = await api.getSettings();
          setIdleTimeoutMinutes(settings.idle_timeout_minutes);
        } catch {
          // Older backends keep the safe 15-minute default.
        }
      } else {
        clearSession();
      }
    } catch {
      clearSession();
    } finally {
      markSessionReady();
    }
  });

  function clearIdleTimer() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  }

  function lockAfterIdle() {
    clearIdleTimer();
    void api.logout().catch(() => {
      /* local lock still wins if the backend is unavailable */
    });
    clearSession();
    showToast("Sesión bloqueada por inactividad. Vuelve a iniciar sesión.", "info");
  }

  function noteActivity() {
    clearIdleTimer();
    if (!canEnter) return;
    const timeout = idleTimeoutMs($idleTimeoutMinutes);
    if (timeout !== null) idleTimer = setTimeout(lockAfterIdle, timeout);
  }

  onMount(() => {
    const events = ["pointerdown", "keydown", "touchstart", "scroll"] as const;
    events.forEach((event) => window.addEventListener(event, noteActivity, { passive: true }));
    noteActivity();
    return () => {
      clearIdleTimer();
      events.forEach((event) => window.removeEventListener(event, noteActivity));
    };
  });

  $effect(() => {
    void canEnter;
    void $idleTimeoutMinutes;
    noteActivity();
  });

  // First-run wizard when session becomes valid (issue #11)
  $effect(() => {
    if (canEnter && !$mustChangePassword) {
      try {
        // Central CRM data is shared between browsers. A browser-local
        // onboarding flag must never make an existing company look new again.
        // Central workspaces are configured from Empresa/Ajustes instead.
        showOnboarding = WEB_DATA_MODE !== "central" && !isOnboardingDone();
      } catch {
        showOnboarding = false;
      }
    } else {
      showOnboarding = false;
    }
  });

  /** Cerrar sesión: API logout best-effort + limpia store (issue #9). */
  async function closeSession() {
    try {
      await api.logout();
    } catch {
      /* ignore network/session errors — still clear local state */
    }
    clearSession();
    showToast("Sesión cerrada");
  }

  async function openAssistant() {
    if (!AiDrawer) {
      const module = await import("$lib/components/AiDrawer.svelte");
      AiDrawer = module.default;
    }
    openAiChat();
  }

  async function onCompanyChange(value: string) {
    const id = Number(value);
    if (!id || switchingCompany) return;
    switchingCompany = true;
    masterMenuOpen = false;
    try {
      const c = await api.setActiveCompany(id);
      setActiveCompanyLocal(c);
      showToast(`Empresa activa: ${c.trade_name}`);
      if (typeof window !== "undefined") {
        const current = new URL(window.location.href);
        const projectMatch = current.pathname.match(/^\/proyectos\/([^/]+)$/);
        let destination = `${current.pathname}${current.search}${current.hash}`;
        if (projectMatch) {
          try {
            // Keep the same project when it is shared with the new company.
            await api.getWorkProject(decodeURIComponent(projectMatch[1]));
          } catch {
            // In a single-project workspace, switching company is effectively
            // switching project: enter its project directly and keep the tab.
            try {
              const available = await api.listWorkProjects();
              destination = available.length === 1
                ? `/proyectos/${available[0].uid}${current.search}${current.hash}`
                : available.length > 1 ? "/proyectos" : "/";
            } catch {
              destination = "/";
            }
          }
        }
        window.location.assign(destination);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : "No se pudo cambiar de empresa", "err");
    } finally {
      switchingCompany = false;
    }
  }

  async function toggleMasterCompanies() {
    if (!$session.user?.is_master || switchingCompany) return;
    switchingCompany = true;
    try {
      const own = masterOwnCompanies.length ? masterOwnCompanies : await api.listCompanies(false);
      masterOwnCompanies = own;
      if (!masterExpanded) {
        const all = await api.listCompanies(true);
        masterExpanded = true;
        masterMenuOpen = true;
        sessionStorage.setItem(MASTER_COMPANY_VIEW_KEY, "1");
        setCompaniesLocal(all);
        showToast(`Vista maestra: ${all.length} empresas`);
      } else {
        masterMenuOpen = !masterMenuOpen;
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : "No se pudo cambiar la vista maestra", "err");
    } finally {
      switchingCompany = false;
    }
  }

  async function onCompanyCreated() {
    masterMenuOpen = false;
    if (typeof window !== "undefined") {
      const current = new URL(window.location.href);
      const isProjectDetail = /^\/proyectos\/[^/]+$/.test(current.pathname);
      const destination = isProjectDetail
        ? "/proyectos"
        : `${current.pathname}${current.search}${current.hash}`;
      window.location.assign(destination);
    }
  }

  async function showOwnCompanies() {
    if (switchingCompany) return;
    switchingCompany = true;
    try {
      const own = masterOwnCompanies.length ? masterOwnCompanies : await api.listCompanies(false);
      masterOwnCompanies = own;
      masterExpanded = false;
      masterMenuOpen = false;
      sessionStorage.removeItem(MASTER_COMPANY_VIEW_KEY);
      setCompaniesLocal(own);
      if (!$session.activeCompanyId || !own.some((company) => company.id === $session.activeCompanyId)) {
        const fallback = own[0];
        if (fallback) {
          switchingCompany = false;
          await onCompanyChange(String(fallback.id));
          return;
        }
      }
      showToast("Mostrando solo tus empresas");
    } catch (error) {
      showToast(error instanceof Error ? error.message : "No se pudo recuperar la vista asignada", "err");
    } finally {
      switchingCompany = false;
    }
  }
</script>

{#if page.url.pathname.startsWith("/recibir/")}
  <!-- Bearer-token document intake is intentionally public and does not load the CRM shell. -->
  <main class="min-h-dvh">{@render children()}</main>
{:else if !$session.ready}
  <div class="flex min-h-screen items-center justify-center p-4">
    <div class="text-center">
      <div class="mx-auto mb-4 flex justify-center">
        <Logo size={48} class="rounded-2xl glow-purple" />
      </div>
      <div class="skeleton mx-auto h-3 w-36"></div>
      <p class="mt-3 text-xs text-[var(--color-muted-dim)]">Comprobando sesión…</p>
    </div>
  </div>
{:else if !canEnter}
  {#if showLogin}
    <LoginScreen onBack={() => (showLogin = false)} />
  {:else}
    <MarketingLanding onEnter={() => (showLogin = true)} />
  {/if}
  <Toast />
{:else if $mustChangePassword}
  <ForcePasswordChange />
  <Toast />
{:else if $session.user?.role === "cliente"}
  <div class="min-h-dvh bg-[var(--color-obsidian)]">
    <header class="flex items-center justify-between border-b border-[var(--color-border)] px-4 py-3 sm:px-8">
      <a href="/portal" class="flex items-center gap-3"><Logo size={36} /><span><strong class="block text-sm">Portal de cliente</strong><small class="text-[var(--color-muted)]">HEXA CRM</small></span></a>
      <div class="flex items-center gap-3"><span class="hidden text-sm text-[var(--color-muted)] sm:inline">{$session.user.display_name}</span><Button variant="ghost" onclick={closeSession}>Salir</Button></div>
    </header>
    <main class="mx-auto max-w-6xl p-4 sm:p-8">{@render children()}</main>
    <Toast />
  </div>
{:else}
    <div class="flex h-dvh max-h-dvh overflow-hidden">
    <!-- Desktop sidebar -->
    <div class="relative z-[500] hidden h-full shrink-0 overflow-visible md:flex">
      <Sidebar onLogout={closeSession} />
    </div>

    <!-- Mobile drawer -->
    {#if mobileNavOpen}
      <div class="fixed inset-0 z-40 md:hidden">
        <button
          class="absolute inset-0 bg-black/60 backdrop-blur-sm"
          aria-label="Cerrar menú"
          onclick={() => (mobileNavOpen = false)}
        ></button>
        <div class="absolute inset-y-0 left-0 z-[500] flex h-full w-[min(18rem,88vw)] overflow-visible shadow-2xl">
          <Sidebar
            forceExpanded
            onNavigate={() => (mobileNavOpen = false)}
            onLogout={closeSession}
          />
        </div>
      </div>
    {/if}

    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header class="app-header flex shrink-0 items-center justify-between gap-3 px-3 py-3 sm:px-5 lg:px-8">
        <div class="app-header-heading flex min-w-0 items-center gap-3 sm:gap-4">
          <button
            type="button"
            class="app-header-menu inline-flex h-10 w-10 shrink-0 items-center justify-center md:hidden"
            aria-label="Abrir menú"
            onclick={() => (mobileNavOpen = true)}
          >
            <span aria-hidden="true">☰</span>
          </button>
          <div class="app-header-number hidden sm:grid" aria-hidden="true">
            <span>{sectionNumberFor(page.url.pathname)}</span>
          </div>
          <div class="min-w-0 border-l border-[var(--color-border)] pl-3 sm:pl-4">
            <p class="app-header-index hidden sm:flex"><span>Espacio de trabajo</span><i></i></p>
            <h1 class="app-header-title editorial-serif truncate text-[var(--color-text)]">
              {metaFor(page.url.pathname).title}
            </h1>
            <p class="app-header-subtitle hidden truncate text-[var(--color-muted-dim)] sm:block">
              {metaFor(page.url.pathname).subtitle}
            </p>
          </div>
        </div>
        <div class="app-header-actions flex shrink-0 items-center gap-1.5 sm:gap-2.5">
          {#if $session.companies.length > 1 || $session.user?.is_master || $isAdmin}
            <div class="app-header-company hidden min-w-0 sm:block" data-company-switcher>
              <div class="mb-1 flex items-center justify-between gap-2">
                <p class="m-0 text-[0.52rem] font-bold uppercase tracking-[0.16em] text-[var(--color-muted-dim)]">Empresa activa</p>
                {#if $session.user?.is_master}
                  <button
                    type="button"
                    class="app-header-master-toggle"
                    aria-pressed={masterMenuOpen}
                    aria-label={masterMenuOpen ? "Cerrar lista de empresas" : "Desplegar todas las empresas"}
                    data-master-companies-toggle
                    disabled={switchingCompany}
                    onclick={toggleMasterCompanies}
                  >
                    {masterMenuOpen ? "Todas ↑" : "Todas ↓"}
                  </button>
                {/if}
              </div>
              {#snippet createCompanyFooter(close: () => void)}
                <button
                  type="button"
                  class="select-option header-company-create-option flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm transition"
                  data-header-create-company
                  onclick={(e) => {
                    e.stopPropagation();
                    close();
                    masterMenuOpen = false;
                    createCompanyOpen = true;
                  }}
                >
                  <span class="grid h-8 w-8 shrink-0 place-items-center rounded-lg border border-purple-400/35 bg-purple-500/15 text-base font-semibold text-[var(--color-purple-bright)]" aria-hidden="true">+</span>
                  <span class="min-w-0 flex-1">
                    <span class="block font-semibold text-[var(--color-purple-bright)]">Nueva empresa</span>
                    <span class="block truncate text-[11px] text-[var(--color-muted-dim)]">Crear y activar en este usuario</span>
                  </span>
                </button>
              {/snippet}
              {#if $session.companies.length > 1 || ($isAdmin && $session.companies.length >= 1)}
                <Select
                  class="header-company-select"
                  showSelectedHint
                  value={String($session.activeCompanyId ?? "")}
                  options={$session.companies.map((company) => ({
                    value: String(company.id),
                    label: company.trade_name,
                    hint: `${company.code} · HEXA CRM`,
                    icon: company.logo_data_url || "/logo-mark.svg",
                  }))}
                  footer={$isAdmin ? createCompanyFooter : undefined}
                  disabled={switchingCompany}
                  onvaluechange={onCompanyChange}
                />
              {:else if $activeCompany}
                <strong class="block truncate text-xs font-medium text-[var(--color-text)]">{$activeCompany.trade_name}</strong>
                <small class="text-[0.55rem] font-bold tracking-[0.12em] text-[var(--color-purple)]">{$activeCompany.code} · HEXA CRM</small>
              {:else if $isAdmin}
                <button
                  type="button"
                  class="inline-flex items-center gap-1.5 rounded-lg border border-purple-400/35 bg-purple-500/15 px-2.5 py-1.5 text-xs font-semibold text-[var(--color-purple-bright)] transition hover:bg-purple-500/25"
                  data-header-create-company
                  onclick={() => {
                    masterMenuOpen = false;
                    createCompanyOpen = true;
                  }}
                >
                  <span aria-hidden="true">+</span>
                  <span>Nueva empresa</span>
                </button>
              {:else}
                <strong class="block truncate text-xs font-medium text-amber-200">Sin empresa asignada</strong>
              {/if}
              {#if masterExpanded && masterMenuOpen}
                <div class="app-header-master-menu" data-master-company-menu>
                  <p>Todas las empresas</p>
                  {#each $session.companies as company}
                    <button
                      type="button"
                      class={company.id === $session.activeCompanyId ? "active" : undefined}
                      disabled={switchingCompany}
                      onclick={() => onCompanyChange(String(company.id))}
                    >
                      <span>
                        <span class="flex items-center gap-2"><img src={company.logo_data_url || "/logo-mark.svg"} alt="" class="company-logo-frame h-7 w-7 rounded-md object-contain" /><strong>{company.trade_name}</strong></span>
                        <small>{company.code} · HEXA CRM</small>
                      </span>
                      {#if masterOwnCompanies.some((own) => own.id === company.id)}
                        <em>Asignada</em>
                      {:else}
                        <em>Global</em>
                      {/if}
                    </button>
                  {/each}
                  {#if $isAdmin}
                    <button
                      type="button"
                      class="create-company"
                      data-master-create-company
                      onclick={() => {
                        masterMenuOpen = false;
                        createCompanyOpen = true;
                      }}
                    >
                      <span><strong>+ Nueva empresa</strong></span>
                      <em>Crear</em>
                    </button>
                  {/if}
                  <button type="button" class="own-view" data-master-own-companies onclick={showOwnCompanies}>
                    <span><strong>← Solo mis empresas</strong></span>
                    <em>Asignadas</em>
                  </button>
                </div>
              {/if}
            </div>
          {:else if $activeCompany}
            <div
              class="app-header-company app-header-company-static hidden sm:block"
              title={$activeCompany.legal_name}
            >
              <p>Empresa activa</p>
              <strong>{$activeCompany.trade_name}</strong>
              <small>{$activeCompany.code} · HEXA CRM</small>
            </div>
          {/if}
          <div class="app-header-user hidden items-center gap-2.5 lg:flex">
            <span class="app-header-avatar" aria-hidden="true">
              {$session.user?.display_name?.slice(0, 1).toUpperCase()}
            </span>
            <div class="min-w-0">
              <p class="truncate text-sm font-medium text-[var(--color-text)]">{$session.user?.display_name}</p>
              <p class="text-[10px] uppercase tracking-[0.16em] text-[var(--color-purple)]">{$session.user?.is_master ? "maestro" : $session.user?.role}</p>
            </div>
          </div>
          <button
            type="button"
            class="app-header-icon-button"
            onclick={toggleTheme}
            aria-label={$theme === "dark" ? "Activar modo claro" : "Activar modo oscuro"}
            title={$theme === "dark" ? "Modo claro" : "Modo oscuro"}
          >
            <span aria-hidden="true">{$theme === "dark" ? "☼" : "◐"}</span>
          </button>
          <Button
            variant="ghost"
            class="app-header-logout !px-3 !py-2 sm:!px-4"
            onclick={closeSession}
            data-logout
            aria-label="Cerrar sesión"
            title="Cerrar sesión"
          >
            <span class="sm:hidden" aria-hidden="true">⎋</span>
            <span class="hidden sm:inline">Salir</span>
            <span class="hidden text-[var(--color-purple)] sm:inline" aria-hidden="true">↗</span>
          </Button>
        </div>
      </header>

      <main class="app-main page-enter min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-3 sm:p-5 md:p-6 lg:p-8">
        {@render children()}
      </main>
    </div>
  </div>

  <CreateCompanyModal bind:open={createCompanyOpen} oncreated={onCompanyCreated} />
  {#if AiDrawer}
    <AiDrawer />
  {/if}
  <button
    type="button"
    class="ai-launcher"
    onclick={openAssistant}
    aria-label="Abrir asistente IA"
    title="Abrir asistente IA"
    data-ai-launcher
  >
    <span class="ai-launcher-orb" aria-hidden="true"><Logo size={38} /></span>
    <span class="ai-launcher-copy"><small>HEXA · IA</small><strong>Asistente</strong></span>
    <span class="ai-launcher-status" aria-hidden="true"></span>
  </button>
  <Toast />
  {#if showOnboarding && !$mustChangePassword}
    <OnboardingWizard onComplete={() => (showOnboarding = false)} />
  {/if}
{/if}
<ConfirmDialogHost />
