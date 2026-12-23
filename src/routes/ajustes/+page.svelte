<script lang="ts">
  import { confirmDialog } from "$lib/stores/confirm-dialog";
  import { onMount } from "svelte";
  import { api, supportsOrcaWorker, usesLocalOrcaBridge } from "$lib/api/client";
  import type { AiHealth, AuthUser, Company, CompanyEntityType, OpenAiOAuthStatus, Settings, UserInput, UserRole, WorkProject } from "$lib/types";
  import {
    DEFAULT_OPENAI_BASE_URL,
    DEFAULT_OPENAI_MODEL,
    RECOMMENDED_OPENAI_MODELS,
  } from "$lib/ai/provider";
  import { VAT_RATES, vatLabel, type VatRate } from "$lib/vat";
  import Button from "$lib/components/Button.svelte";
  import Card from "$lib/components/Card.svelte";
  import Input from "$lib/components/Input.svelte";
  import Badge from "$lib/components/Badge.svelte";
  import Modal from "$lib/components/Modal.svelte";
  import Select from "$lib/components/Select.svelte";
  import CreateCompanyModal from "$lib/components/CreateCompanyModal.svelte";
  import PluginManager from "$lib/components/PluginManager.svelte";
  import FiscalSettings from "$lib/components/FiscalSettings.svelte";
  import { showToast } from "$lib/stores/ui";
  import {
    currentUser,
    activeCompany,
    isAdmin,
    session,
    clearSession,
    setActiveCompanyLocal,
    updateCurrentUser,
    setCompaniesLocal,
    setIdleTimeoutMinutes,
  } from "$lib/stores/session";
  import { normalizeIdleTimeoutMinutes } from "$lib/auth/idle-timeout";
  import { parseBackupJson, type BackupEnvelope } from "$lib/backup/backup";
  import { theme, toggleTheme } from "$lib/stores/theme";
  import { TEMP_PASSWORD_LENGTH } from "$lib/auth/password-policy";
  import { userAvatarDataUrl } from "$lib/users/user-avatar";
  import { projectLogoDataUrl } from "$lib/projects/project-logo";
  import {
    applyGitHubUpdate,
    checkGitHubUpdate,
    getAppVersion,
    DEFAULT_RELEASES_PAGE,
  } from "$lib/update/check";
  import type { UpdateStatus } from "$lib/update/version";
  import { openExternalUrl } from "$lib/update/open-url";
  import {
    AJUSTES_SECTION_STORAGE_KEY,
    type AjustesSectionId,
    resolveActiveSection,
    sectionById,
    visibleAjustesSections,
  } from "$lib/settings/sections";
  import {
    defaultOrcaLocalConfig,
    loadOrcaBridgeToken,
    loadOrcaLocalConfig,
    isLoopbackBridgeUrl,
    saveOrcaBridgeToken,
    saveOrcaLocalConfig,
  } from "$lib/work/orca-bridge";

  let settings = $state<Settings | null>(null);
  let health = $state<AiHealth | null>(null);
  let openaiOAuth = $state<OpenAiOAuthStatus | null>(null);
  let openaiOAuthBusy = $state(false);
  let openaiOAuthError = $state("");
  let users = $state<AuthUser[]>([]);
  let clientProjects = $state<WorkProject[]>([]);
  let loading = $state(true);
  let defaultVatStr = $state("21");
  let roleStr = $state<string>("cajero");
  let clientProjectStr = $state("");
  let whatsappStatus = $state<{ connected: boolean; logged_in: boolean; user_phone: string; shared_from_company_id?: number | null; shared_from_company_name?: string | null; webhook_trace?: { at?: string; state?: string; error?: string; event?: string; reason?: string } | null } | null>(null);
  let whatsappLinks = $state<{ company_id: number; trade_name: string; phone: string }[]>([]);
  let selectedWhatsAppCompany = $state("");
  let whatsappQr = $state("");
  let whatsappBusy = $state(false);
  let whatsappForm = $state({ phone: "", message: "", confirmed: false });
  let whatsappError = $state("");
  let companyLogoBusy = $state(false);
  let companyLogoError = $state("");
  let companyBusy = $state(false);
  let companyError = $state("");
  let companyForm = $state<{ legal_name: string; trade_name: string; nif: string; kind: Company["kind"]; entity_type: CompanyEntityType; address: string; postal_code: string; city: string; province: string; country: string; email: string; phone: string }>({ legal_name: "", trade_name: "", nif: "", kind: "generic", entity_type: "otra", address: "", postal_code: "", city: "", province: "", country: "España", email: "", phone: "" });
  let createCompanyModal = $state(false);

  $effect(() => {
    const company = $activeCompany;
    if (!company) return;
    companyForm = {
      legal_name: company.legal_name,
      trade_name: company.trade_name,
      nif: company.nif,
      kind: company.kind,
      entity_type: company.entity_type ?? "otra",
      address: company.address ?? "",
      postal_code: company.postal_code ?? "",
      city: company.city ?? "",
      province: company.province ?? "",
      country: company.country ?? "España",
      email: company.email ?? "",
      phone: company.phone ?? "",
    };
  });

  let appVersion = $state(getAppVersion());
  let updateStatus = $state<UpdateStatus | null>(null);
  let updateBusy = $state(false);

  let activeSection = $state<AjustesSectionId>("tienda");

  let userModal = $state(false);
  let userAvatarDragActive = $state(false);
  let editingUser = $state<AuthUser | null>(null);
  let userForm = $state({
    username: "",
    display_name: "",
    phone: "",
    avatar_data_url: "",
    role: "cajero" as UserRole,
    active: true,
  });

  let createdTempPassword = $state<string | null>(null);
  let tempModal = $state(false);
  let restorePreview = $state<BackupEnvelope | null>(null);
  let restoreBusy = $state(false);

  let pinForm = $state({ current: "", next: "", confirm: "" });
  let orcaConfig = $state(defaultOrcaLocalConfig());
  let orcaBridgeToken = $state("");

  const runtimeMode = $derived(
    api.isTauri() ? "Tauri · SQLite" : "Web · API / Postgres o localStorage",
  );

  const navSections = $derived(visibleAjustesSections($isAdmin));
  const activeMeta = $derived(sectionById(activeSection));

  function setSection(id: AjustesSectionId) {
    activeSection = resolveActiveSection(id, $isAdmin);
    if (activeSection === "whatsapp" || activeSection === "plugins") loadWhatsAppStatus();
    if (typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.setItem(AJUSTES_SECTION_STORAGE_KEY, activeSection);
      } catch {
        /* ignore */
      }
    }
  }

  function openWhatsAppPanel() {
    // WhatsApp is an integration, not a separate business area. Keep the
    // legacy panel reachable from Plugins without exposing a duplicate tab.
    activeSection = "whatsapp";
    loadWhatsAppStatus();
    try {
      sessionStorage.setItem(AJUSTES_SECTION_STORAGE_KEY, activeSection);
    } catch {
      /* ignore */
    }
  }

  async function loadWhatsAppStatus() {
    whatsappError = "";
    try {
      const [status, links] = await Promise.all([api.whatsappStatus(), api.whatsappAvailableLinks()]);
      whatsappStatus = status;
      whatsappLinks = links;
      if (!links.some((link) => String(link.company_id) === selectedWhatsAppCompany)) selectedWhatsAppCompany = links[0] ? String(links[0].company_id) : "";
    } catch (error) {
      whatsappStatus = null;
      whatsappLinks = [];
      whatsappError = error instanceof Error ? error.message : "No se pudo consultar WhatsApp";
    }
  }

  async function useSharedWhatsApp() {
    const sourceCompanyId = Number(selectedWhatsAppCompany);
    if (!Number.isInteger(sourceCompanyId) || whatsappBusy) return;
    whatsappBusy = true;
    whatsappError = "";
    try {
      await api.whatsappUseSharedLink(sourceCompanyId);
      whatsappQr = "";
      await loadWhatsAppStatus();
      showToast("Número de WhatsApp compartido con esta empresa");
    } catch (error) {
      whatsappError = error instanceof Error ? error.message : "No se pudo compartir el número";
    } finally {
      whatsappBusy = false;
    }
  }

  async function connectWhatsApp() {
    whatsappBusy = true;
    whatsappError = "";
    try {
      const result = await api.whatsappLoginQr();
      whatsappQr = result.qr_data || result.qr_url;
      showToast("Escanea el QR desde Dispositivos vinculados de WhatsApp");
    } catch (error) {
      whatsappError = error instanceof Error ? error.message : "No se pudo generar el QR";
    } finally {
      whatsappBusy = false;
    }
  }

  async function disconnectWhatsApp() {
    whatsappBusy = true;
    try {
      await api.whatsappLogout();
      whatsappQr = "";
      await loadWhatsAppStatus();
      showToast("WhatsApp desconectado");
    } catch (error) {
      whatsappError = error instanceof Error ? error.message : "No se pudo desconectar";
    } finally {
      whatsappBusy = false;
    }
  }

  async function sendWhatsApp() {
    whatsappBusy = true;
    whatsappError = "";
    try {
      await api.whatsappSend(whatsappForm.phone, whatsappForm.message, whatsappForm.confirmed);
      whatsappForm = { phone: "", message: "", confirmed: false };
      showToast("WhatsApp enviado");
    } catch (error) {
      whatsappError = error instanceof Error ? error.message : "No se pudo enviar el WhatsApp";
    } finally {
      whatsappBusy = false;
    }
  }

  async function load() {
    loading = true;
    try {
      const loaded = await api.getSettings();
      settings = {
        ...loaded,
        ai_provider: loaded.ai_provider ?? "auto",
        openai_model: loaded.openai_model ?? DEFAULT_OPENAI_MODEL,
        openai_base_url: loaded.openai_base_url ?? DEFAULT_OPENAI_BASE_URL,
        openai_oauth_client_id: loaded.openai_oauth_client_id ?? "",
      };
      defaultVatStr = String(settings.default_vat);
      setIdleTimeoutMinutes(settings.idle_timeout_minutes);
      // Ollama is optional in the web Worker. Its unavailable RPC must not
      // prevent the rest of Ajustes, especially the admin user directory.
      try {
        health = await api.ollamaHealth();
      } catch {
        health = null;
      }
      if ($isAdmin) {
        users = await api.listUsers();
        clientProjects = (await api.listWorkProjects()).filter((project) => project.status !== "archived");
      }
      try {
        openaiOAuth = await api.openaiOAuthStatus();
      } catch {
        openaiOAuth = null;
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    let stored: string | null = null;
    if (typeof sessionStorage !== "undefined") {
      try {
        stored = sessionStorage.getItem(AJUSTES_SECTION_STORAGE_KEY);
      } catch {
        stored = null;
      }
    }
    const requested = new URLSearchParams(window.location.search).get("seccion");
    activeSection = resolveActiveSection(requested ?? stored, $isAdmin);
    if (activeSection === "plugins") loadWhatsAppStatus();
    orcaConfig = loadOrcaLocalConfig();
    orcaBridgeToken = loadOrcaBridgeToken();
    load();
  });

  // If role flips and current section is admin-only, land on a safe tab.
  $effect(() => {
    // The WhatsApp panel is a legacy deep-link now opened from Plugins.
    if (activeSection !== "whatsapp") {
      activeSection = resolveActiveSection(activeSection, $isAdmin);
    }
  });

  async function save() {
    if (!settings) return;
    try {
      settings.default_vat = Number(defaultVatStr) as VatRate;
      const saved = await api.updateSettings(settings);
      settings = {
        ...saved,
        ai_provider: saved.ai_provider ?? "auto",
        openai_model: saved.openai_model ?? DEFAULT_OPENAI_MODEL,
        openai_base_url: saved.openai_base_url ?? DEFAULT_OPENAI_BASE_URL,
        openai_oauth_client_id: saved.openai_oauth_client_id ?? "",
      };
      try {
        health = await api.ollamaHealth();
      } catch {
        health = null;
      }
      try {
        openaiOAuth = await api.openaiOAuthStatus();
      } catch {
        openaiOAuth = null;
      }
      setIdleTimeoutMinutes(settings.idle_timeout_minutes);
      showToast("Ajustes guardados");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    }
  }

  async function resetDemo() {
    if (!await confirmDialog("Se perderán los datos actuales y se restaurarán los datos de demostración.", { title: "Restaurar datos de demostración", confirmLabel: "Restaurar", danger: true })) {
      return;
    }
    try {
      await api.resetDemo();
      showToast("Demo restaurada — vuelve a iniciar sesión");
      clearSession();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    }
  }

  async function exportBackup() {
    try {
      const envelope = await api.exportBackup();
      const blob = new Blob([JSON.stringify(envelope, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `hexa-crm-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      settings = await api.getSettings();
      showToast("Copia de seguridad descargada");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error al exportar", "err");
    }
  }

  async function inspectBackupFile(event: Event) {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    restorePreview = null;
    if (!file) return;
    try {
      const validation = await parseBackupJson(await file.text());
      if (!validation.ok) {
        showToast(validation.error, "err");
        return;
      }
      restorePreview = validation.envelope;
    } catch {
      showToast("No se pudo leer la copia. Elige un JSON válido.", "err");
    }
  }

  async function restoreBackup() {
    if (!restorePreview) return;
    if (!await confirmDialog("Se sustituirán los datos locales por esta copia y se cerrará la sesión.", { title: "Restaurar copia de seguridad", confirmLabel: "Restaurar copia", danger: true })) {
      return;
    }
    restoreBusy = true;
    try {
      const result = await api.restoreBackup(restorePreview);
      clearSession();
      const imported = result?.imported;
      const totalImported = imported ? Object.values(imported).reduce((sum, value) => sum + Number(value || 0), 0) : 0;
      showToast(totalImported ? `Migración completada: ${totalImported} registros importados. Inicia sesión de nuevo.` : "Copia restaurada. Inicia sesión de nuevo.");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "No se pudo restaurar la copia", "err");
    } finally {
      restoreBusy = false;
    }
  }

  function openCreateUser() {
    editingUser = null;
    userForm = { username: "", display_name: "", phone: "", avatar_data_url: "", role: "cajero", active: true };
    roleStr = "cajero";
    clientProjectStr = "";
    userModal = true;
  }

  function openEditUser(u: AuthUser) {
    editingUser = u;
    userForm = {
      username: u.username,
      display_name: u.display_name,
      phone: u.phone,
      avatar_data_url: u.avatar_data_url ?? "",
      role: u.role,
      active: u.active,
    };
    roleStr = u.role;
    clientProjectStr = String(u.project_ids?.[0] ?? "");
    userModal = true;
  }

  async function saveUser() {
    const input: UserInput = {
      id: editingUser?.id,
      username: userForm.username,
      display_name: userForm.display_name,
      phone: userForm.phone,
      avatar_data_url: userForm.avatar_data_url,
      role: (roleStr === "cliente" ? "cliente" : roleStr === "admin" ? "admin" : "cajero") as UserRole,
      project_ids: roleStr === "cliente" && clientProjectStr ? [Number(clientProjectStr)] : [],
      active: userForm.active,
    };
    try {
      const result = await api.upsertUser(input);
      let welcomeWarning = "";
      if (!editingUser && input.role === "cliente" && input.phone?.trim()) {
        const project = clientProjects.find((entry) => entry.id === input.project_ids?.[0]);
        const rawPhone = input.phone.trim();
        const destination = /^\d{9}$/.test(rawPhone.replace(/\D/g, ""))
          ? `+34${rawPhone.replace(/\D/g, "")}`
          : rawPhone;
        const projectName = project?.name ?? "tu proyecto";
        const message = `¡Bienvenido/a! 👋\n\nTe hemos dado de alta en el proyecto ${projectName}.\n\nDesde tu portal podrás consultar el resumen y el estado del proyecto, sus hitos, las tareas en modo lectura y las facturas que te enviemos. También podrás crear solicitudes y conversar con el equipo sobre bugs, sugerencias, mejoras o preguntas.\n\nPor WhatsApp puedes enviarnos documentos y contactar con el equipo. Para registrar bugs o sugerencias y seguir su estado, utiliza la sección Solicitudes del portal.`;
        try {
          await api.whatsappSend(destination, message, true);
        } catch (cause) {
          welcomeWarning = cause instanceof Error ? cause.message : "No se pudo enviar el WhatsApp de bienvenida";
        }
      }
      if ($currentUser?.id === result.user.id) updateCurrentUser(result.user);
      userModal = false;
      if (result.temporary_password) {
        createdTempPassword = result.temporary_password;
        tempModal = true;
        showToast("Usuario creado — copia la contraseña temporal");
      } else {
        showToast(editingUser ? "Usuario actualizado" : "Usuario creado");
      }
      users = await api.listUsers();
      if (welcomeWarning) showToast(`Usuario creado, pero el WhatsApp no se envió: ${welcomeWarning}`, "err");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    }
  }

  async function handleUserAvatar(file: File | undefined) {
    if (!file) return;
    try {
      userForm.avatar_data_url = await userAvatarDataUrl(file);
    } catch (error) {
      showToast(error instanceof Error ? error.message : "No se pudo cargar la foto", "err");
    }
  }

  async function handleCompanyLogo(file: File | undefined) {
    if (!file || companyLogoBusy || !$activeCompany) return;
    companyLogoBusy = true;
    companyLogoError = "";
    try {
      const updated = await api.updateCompanyProfile({ logo_data_url: await projectLogoDataUrl(file) });
      setCompaniesLocal($session.companies.map((company) => company.id === updated.id ? updated : company));
      showToast("Logo de la empresa actualizado");
    } catch (error) {
      companyLogoError = error instanceof Error ? error.message : "No se pudo guardar el logo";
    } finally {
      companyLogoBusy = false;
    }
  }

  async function removeCompanyLogo() {
    if (companyLogoBusy || !$activeCompany) return;
    companyLogoBusy = true;
    companyLogoError = "";
    try {
      const updated = await api.updateCompanyProfile({ logo_data_url: "" });
      setCompaniesLocal($session.companies.map((company) => company.id === updated.id ? updated : company));
      showToast("Logo eliminado");
    } catch (error) {
      companyLogoError = error instanceof Error ? error.message : "No se pudo eliminar el logo";
    } finally {
      companyLogoBusy = false;
    }
  }

  async function saveCompanyProfile() {
    if (!$activeCompany || companyBusy) return;
    companyBusy = true;
    companyError = "";
    try {
      const updated = await api.updateCompanyProfile(companyForm);
      setCompaniesLocal($session.companies.map((company) => company.id === updated.id ? updated : company));
      showToast("Datos de empresa guardados");
    } catch (error) {
      companyError = error instanceof Error ? error.message : "No se pudieron guardar los datos de la empresa";
    } finally {
      companyBusy = false;
    }
  }

  function openCreateCompany() {
    createCompanyModal = true;
  }

  function dropUserAvatar(event: DragEvent) {
    event.preventDefault();
    userAvatarDragActive = false;
    void handleUserAvatar(event.dataTransfer?.files?.[0]);
  }

  async function regenTemp(u: AuthUser) {
    if (
      !await confirmDialog(
        `¿Generar nueva contraseña temporal de ${TEMP_PASSWORD_LENGTH} caracteres para @${u.username}?`,
        { title: "Regenerar contraseña temporal", confirmLabel: "Generar contraseña", danger: true },
      )
    ) {
      return;
    }
    try {
      const result = await api.upsertUser({
        id: u.id,
        username: u.username,
        display_name: u.display_name,
        role: u.role,
        active: u.active,
        pin: "__regen_temp__",
      });
      if (result.temporary_password) {
        createdTempPassword = result.temporary_password;
        tempModal = true;
      }
      users = await api.listUsers();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    }
  }

  async function changePin() {
    if (pinForm.next !== pinForm.confirm) {
      showToast("Las contraseñas nuevas no coinciden", "err");
      return;
    }
    try {
      await api.changeOwnPin(pinForm.current, pinForm.next);
      pinForm = { current: "", next: "", confirm: "" };
      showToast("Contraseña actualizada");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "err");
    }
  }

  async function copyTemp() {
    if (!createdTempPassword) return;
    try {
      await navigator.clipboard.writeText(createdTempPassword);
      showToast("Contraseña copiada");
    } catch {
      showToast("Copia manualmente la contraseña", "info");
    }
  }

  function shellQuote(value: string) {
    return `'${value.replaceAll("'", `'\\''`)}'`;
  }

  function saveOrcaConfig() {
    try {
      saveOrcaLocalConfig(orcaConfig);
      saveOrcaBridgeToken(orcaBridgeToken);
      showToast("Configuración local de Orca guardada");
    } catch {
      showToast("No se pudo guardar la configuración en este equipo", "err");
    }
  }

  function orcaCommand(token: string) {
    if (usesLocalOrcaBridge()) {
      const bridgePort = new URL(orcaConfig.bridge_url).port || "4765";
      return [
        `HEXA_ORCA_BRIDGE_TOKEN=${shellQuote(orcaBridgeToken.trim())}`,
        `HEXA_ORCA_BRIDGE_PORT=${shellQuote(bridgePort)}`,
        `HEXA_ORCA_BRIDGE_ORIGINS=${shellQuote(window.location.origin)}`,
        `HEXA_ORCA_REPO_PATH=${shellQuote(orcaConfig.repo_path.trim())}`,
        `HEXA_ORCA_BASE_BRANCH=${shellQuote(orcaConfig.base_branch.trim() || "dev")}`,
        "npm run orca:worker",
      ].join(" \\\n  ");
    }
    const companyId = $session.activeCompanyId;
    return [
      `HEXA_CRM_URL=${shellQuote(orcaConfig.crm_url.trim())}`,
      `HEXA_CRM_AGENT_TOKEN=${shellQuote(token)}`,
      `HEXA_ORCA_COMPANY_ID=${shellQuote(String(companyId ?? ""))}`,
      `HEXA_ORCA_REPO_PATH=${shellQuote(orcaConfig.repo_path.trim())}`,
      `HEXA_ORCA_BASE_BRANCH=${shellQuote(orcaConfig.base_branch.trim() || "dev")}`,
      `HEXA_ORCA_POLL_MS=${shellQuote(orcaConfig.poll_ms.trim() || "10000")}`,
      "npm run orca:worker",
    ].join(" \\\n  ");
  }

  async function copyOrcaCommand() {
    if (!usesLocalOrcaBridge() && (!$session.token || !$session.activeCompanyId)) {
      showToast("La sesión no tiene token o empresa activa", "err");
      return;
    }
    if (!orcaConfig.crm_url.trim() || !orcaConfig.repo_path.trim()) {
      showToast("Completa la URL de Hexa y la ruta local del repositorio", "err");
      return;
    }
    if (usesLocalOrcaBridge() && !orcaBridgeToken.trim()) {
      showToast("Genera o introduce una clave de emparejamiento local", "err");
      return;
    }
    if (usesLocalOrcaBridge() && !isLoopbackBridgeUrl(orcaConfig.bridge_url)) {
      showToast("La URL del puente debe ser http://127.0.0.1 o http://localhost", "err");
      return;
    }
    saveOrcaConfig();
    try {
      await navigator.clipboard.writeText(orcaCommand($session.token ?? ""));
      showToast(usesLocalOrcaBridge() ? "Comando del puente local copiado" : "Comando del worker copiado; contiene un token de sesión privado", "info");
    } catch {
      showToast("No se pudo copiar el comando", "err");
    }
  }

  function generateOrcaBridgeToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(24));
    orcaBridgeToken = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    saveOrcaBridgeToken(orcaBridgeToken);
    showToast("Clave local generada para esta sesión");
  }

  function selectModel(m: string) {
    if (settings) settings.ollama_model = m;
  }

  function selectOpenAiModel(m: string) {
    if (settings) settings.openai_model = m;
  }

  async function refreshAiStates() {
    try {
      openaiOAuth = await api.openaiOAuthStatus();
    } catch {
      openaiOAuth = null;
    }
    try {
      health = await api.ollamaHealth();
    } catch {
      health = null;
    }
  }

  async function connectChatGptOAuth() {
    if (openaiOAuthBusy) return;
    openaiOAuthBusy = true;
    openaiOAuthError = "";
    const popup = typeof window !== "undefined"
      ? window.open("", "hexa-openai-oauth", "popup,width=560,height=720")
      : null;
    try {
      if ($isAdmin && settings) {
        const nextClientId = (settings.openai_oauth_client_id ?? "").trim();
        await api.updateSettings({ openai_oauth_client_id: nextClientId });
      }
      const { authorization_url } = await api.openaiOAuthConnect();
      if (!popup) {
        throw new Error("El navegador bloqueó la ventana emergente de ChatGPT");
      }
      popup.location.href = authorization_url;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          window.clearTimeout(timeout);
          window.clearInterval(closedPoll);
          window.removeEventListener("message", onMessage);
        };
        const timeout = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error("La autorización con ChatGPT ha caducado"));
        }, 5 * 60_000);
        const closedPoll = window.setInterval(() => {
          if (settled || !popup.closed) return;
          settled = true;
          cleanup();
          reject(new Error("Ventana de inicio de sesión cerrada antes de completar OAuth"));
        }, 600);
        function onMessage(event: MessageEvent) {
          if (event.origin !== window.location.origin || event.data?.type !== "hexa-openai-oauth") return;
          if (settled) return;
          settled = true;
          cleanup();
          if (event.data.ok) resolve();
          else reject(new Error(event.data.message || "ChatGPT no autorizó la conexión"));
        }
        window.addEventListener("message", onMessage);
      });
      await refreshAiStates();
      showToast("ChatGPT conectado con OAuth");
    } catch (e) {
      if (popup && !popup.closed) popup.close();
      const msg = e instanceof Error ? e.message : "No se pudo conectar ChatGPT";
      openaiOAuthError = msg;
      showToast(msg, "err");
    } finally {
      openaiOAuthBusy = false;
    }
  }

  async function disconnectChatGptOAuth() {
    if (openaiOAuthBusy) return;
    openaiOAuthBusy = true;
    openaiOAuthError = "";
    try {
      await api.openaiOAuthDisconnect();
      await refreshAiStates();
      showToast("ChatGPT OAuth desconectado");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "No se pudo desconectar ChatGPT";
      openaiOAuthError = msg;
      showToast(msg, "err");
    } finally {
      openaiOAuthBusy = false;
    }
  }

  function isConfiguredModelAvailable() {
    if (!settings || !health?.models.length) return false;
    if (health.provider === "openai" || health.provider === "openai_oauth") {
      const selectedOpenAi = (settings.openai_model ?? "").trim();
      return Boolean(selectedOpenAi && health.models.includes(selectedOpenAi));
    }
    const selected = settings.ollama_model.replace(/:latest$/, "");
    return health.models.some((model) => model.replace(/:latest$/, "") === selected);
  }

  async function onCheckUpdate() {
    updateBusy = true;
    updateStatus = null;
    try {
      updateStatus = await checkGitHubUpdate({ isDesktop: api.isTauri() });
      if (updateStatus.kind === "error") {
        showToast(updateStatus.message, "err");
      } else if (updateStatus.kind === "update_available") {
        showToast(updateStatus.message, "info");
      } else {
        showToast(updateStatus.message);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Error al comprobar actualizaciones";
      updateStatus = {
        kind: "error",
        current_version: appVersion,
        latest_version: null,
        release_name: null,
        html_url: null,
        download_url: null,
        message: msg,
        can_install_in_app: false,
      };
      showToast(msg, "err");
    } finally {
      updateBusy = false;
    }
  }

  async function onApplyUpdate() {
    if (!updateStatus) {
      showToast("Primero comprueba si hay actualizaciones", "info");
      return;
    }
    updateBusy = true;
    try {
      const result = await applyGitHubUpdate(updateStatus, openExternalUrl, {
        isDesktop: api.isTauri(),
      });
      showToast(result.message, result.ok ? "info" : "err");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error al abrir la descarga", "err");
    } finally {
      updateBusy = false;
    }
  }

  function openReleasesPage() {
    openExternalUrl(DEFAULT_RELEASES_PAGE);
  }
</script>

{#if loading || !settings}
  <div class="space-y-4" data-ajustes-loading>
    <div class="skeleton h-14 w-full max-w-md"></div>
    <div class="grid gap-4 lg:grid-cols-[14rem_1fr]">
      <div class="skeleton h-64"></div>
      <div class="skeleton h-72"></div>
    </div>
  </div>
{:else}
  <!-- Page header: calm orientation, not a wall of forms -->
  <header
    class="settings-intro workspace-intro workspace-intro-compact mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"
    data-ajustes-header
  >
    <div>
      <p class="workspace-index">07 / AJUSTES</p>
      <h1>Tu espacio,<br /><em>a tu manera.</em></h1>
      <p class="mt-1 max-w-lg text-sm text-[var(--color-muted)]">
        Elige una categoría a la izquierda. Solo ves lo que necesitas en cada momento.
      </p>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <p class="hidden text-xs text-[var(--color-muted-dim)] sm:block" data-ajustes-context>
        {$currentUser?.display_name ?? "—"}
        ·
        {settings.shop_name || "Sin empresa"}
      </p>
      <Button variant="secondary" onclick={load}>Recargar</Button>
      {#if activeMeta.hasSave}
        <Button onclick={save} data-ajustes-save-header>Guardar ajustes</Button>
      {/if}
    </div>
  </header>

  <!-- Category shell: progressive disclosure -->
  <div
    class="grid gap-4 lg:grid-cols-[13.5rem_minmax(0,1fr)] xl:grid-cols-[15rem_minmax(0,1fr)]"
    data-ajustes-shell
  >
    <!-- Nav rail (pills on small screens) -->
    <nav
      class="flex gap-1.5 overflow-x-auto pb-1 lg:flex-col lg:overflow-visible lg:pb-0"
      data-ajustes-nav
      aria-label="Categorías de ajustes"
    >
      {#each navSections as sec (sec.id)}
        <button
          type="button"
          data-ajustes-nav-item={sec.id}
          data-active={activeSection === sec.id ? "true" : "false"}
          class="shrink-0 rounded-xl border px-3 py-2.5 text-left text-sm transition lg:w-full
            {activeSection === sec.id
            ? 'border-purple-400/40 bg-purple-500/15 text-[var(--color-purple-bright)] shadow-[0_0_20px_rgba(168,85,247,0.12)]'
            : 'border-transparent bg-black/20 text-[var(--color-muted)] hover:border-[var(--color-border)] hover:bg-white/[0.03] hover:text-[var(--color-text)]'}
            {sec.danger && activeSection !== sec.id ? 'text-rose-200/70' : ''}"
          onclick={() => setSection(sec.id)}
        >
          <span class="block font-medium leading-tight">{sec.label}</span>
          {#if sec.adminOnly}
            <span class="mt-0.5 block text-[0.65rem] opacity-70">Admin</span>
          {/if}
          {#if sec.danger}
            <span class="mt-0.5 block text-[0.65rem] opacity-70">Zona sensible</span>
          {/if}
        </button>
      {/each}
    </nav>

    <!-- Single focus panel -->
    <div class="min-w-0" data-ajustes-panel={activeSection} data-ajustes-active={activeSection}>
      {#if activeSection === "cuenta"}
        <Card
          lift={false}
          class="relative overflow-hidden border border-[var(--color-border)] !p-5"
        >
          <div
            class="pointer-events-none absolute -right-8 -top-8 h-28 w-28 rounded-full bg-purple-500/10 blur-2xl"
          ></div>
          <div class="relative max-w-3xl">
            <p class="section-label mb-1">Seguridad</p>
            <h2 class="text-lg font-semibold text-[var(--color-text)]">{activeMeta.title}</h2>
            <p class="mt-1 mb-5 text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>

            <div
              class="mb-5 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--color-border)] bg-black/25 px-3 py-2.5 text-sm"
            >
              <span class="font-medium text-[var(--color-text)]">
                {$currentUser?.display_name ?? "—"}
              </span>
              <span class="text-[var(--color-muted-dim)]">@{$currentUser?.username}</span>
              <Badge tone={$currentUser?.role === "admin" ? "ai" : "ok"}>
                {$currentUser?.role}
              </Badge>
            </div>

            <div class="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--color-border)] bg-black/20 px-3 py-3">
              <div>
                <p class="text-sm font-medium text-[var(--color-text)]">Aspecto</p>
                <p class="mt-0.5 text-xs text-[var(--color-muted)]">Tema {$theme === "dark" ? "oscuro" : "claro"}, guardado en este dispositivo.</p>
              </div>
              <Button variant="secondary" onclick={toggleTheme} data-theme-toggle>
                Usar modo {$theme === "dark" ? "claro" : "oscuro"}
              </Button>
            </div>

            <form
              class="grid grid-cols-1 gap-3"
              onsubmit={(e) => {
                e.preventDefault();
                changePin();
              }}
            >
              <Input label="Actual" type="password" bind:value={pinForm.current} required />
              <div class="grid gap-3 sm:grid-cols-2">
                <Input label="Nueva" type="password" bind:value={pinForm.next} required />
                <Input label="Confirmar" type="password" bind:value={pinForm.confirm} required />
              </div>
              <div class="pt-1">
                <Button type="submit" variant="secondary">Actualizar contraseña</Button>
              </div>
            </form>

            {#if $isAdmin}
              <div class="mt-6 border-t border-[var(--color-border)] pt-5">
                <p class="section-label mb-1">Mostrador compartido</p>
                <h3 class="text-sm font-semibold text-[var(--color-text)]">Bloqueo por inactividad</h3>
                <p class="mt-1 text-xs text-[var(--color-muted)]">
                  Tras este tiempo se cierra la sesión en pantalla. Usa 0 para desactivarlo.
                </p>
                <div class="mt-3 flex flex-wrap items-end gap-2">
                  <label class="flex w-40 flex-col gap-1.5 text-sm">
                    <span class="font-medium text-[var(--color-muted)]">Minutos (0–480)</span>
                    <input
                      class="field w-full"
                      type="number"
                      min="0"
                      max="480"
                      value={settings.idle_timeout_minutes}
                      oninput={(event) => {
                        settings!.idle_timeout_minutes = normalizeIdleTimeoutMinutes(
                          Number((event.currentTarget as HTMLInputElement).value),
                        );
                      }}
                    />
                  </label>
                  <Button onclick={save}>Guardar bloqueo</Button>
                </div>
              </div>
            {/if}
          </div>
        </Card>
      {:else if activeSection === "whatsapp"}
        <Card lift={false} class="border border-emerald-400/20 !p-5">
          <div class="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p class="section-label mb-1 !text-emerald-300/80">Mensajería de empresa</p>
              <h2 class="text-lg font-semibold text-[var(--color-text)]">{activeMeta.title}</h2>
              <p class="mt-1 text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>
            </div>
            <Badge tone={whatsappStatus?.connected || whatsappStatus?.logged_in ? "ok" : "warn"}>
              {whatsappStatus?.connected || whatsappStatus?.logged_in ? "Conectado" : "Sin conectar"}
            </Badge>
          </div>

          <div class="mt-4 rounded-xl border border-[var(--color-border)] bg-black/20 p-4">
            <p class="text-sm font-medium text-[var(--color-text)]">Número de WhatsApp conectado: {whatsappStatus?.user_phone || "Sin configurar"}</p>
            {#if whatsappStatus?.shared_from_company_name}
              <p class="mt-1 text-xs text-emerald-200">Usando el WhatsApp vinculado en <strong>{whatsappStatus.shared_from_company_name}</strong>. No necesitas escanear otro QR.</p>
            {:else}
              <p class="mt-1 text-xs text-[var(--color-muted)]">Este número queda vinculado a la empresa activa. Si se comparte entre varias empresas, al recibir un documento se preguntará primero a cuál pertenece.</p>
            {/if}
            <div class="mt-3 flex flex-wrap gap-2">
              {#if whatsappStatus?.connected || whatsappStatus?.logged_in}
                <Button variant="danger" disabled={whatsappBusy} onclick={disconnectWhatsApp}>{whatsappStatus?.shared_from_company_id ? "Dejar de usar este número" : "Desconectar"}</Button>
              {:else}
                <Button disabled={whatsappBusy || !($currentUser?.phone)} onclick={connectWhatsApp}>{whatsappBusy ? "Preparando…" : "Conectar con QR"}</Button>
              {/if}
              <Button variant="secondary" disabled={whatsappBusy} onclick={loadWhatsAppStatus}>Actualizar estado</Button>
            </div>
            {#if !whatsappStatus?.connected && !whatsappStatus?.logged_in && whatsappLinks.length > 0}
              <div class="mt-4 border-t border-[var(--color-border)] pt-4">
                <Select
                  label="Usar un número ya vinculado en otra empresa"
                  bind:value={selectedWhatsAppCompany}
                  options={whatsappLinks.map((link) => ({ value: String(link.company_id), label: `${link.trade_name} · ${link.phone}` }))}
                  placeholder="Seleccionar empresa…"
                  disabled={whatsappBusy}
                />
                <Button class="mt-2" variant="secondary" disabled={whatsappBusy || !selectedWhatsAppCompany} onclick={useSharedWhatsApp}>Usar este número</Button>
                <p class="mt-2 text-[11px] text-[var(--color-muted-dim)]">La empresa activa podrá enviar mensajes y recibir documentos con ese mismo número. Cada empresa seguirá manteniendo sus datos separados.</p>
              </div>
            {/if}
          </div>

          {#if whatsappQr}
            <div class="mt-4 rounded-xl border border-emerald-400/25 bg-white p-4 text-center">
              <img src={whatsappQr} alt="Código QR para vincular WhatsApp" class="mx-auto h-64 w-64 object-contain" />
              <p class="mt-2 text-xs text-slate-700">WhatsApp → Dispositivos vinculados → Vincular dispositivo</p>
            </div>
          {/if}

          {#if whatsappStatus?.connected || whatsappStatus?.logged_in}
            <form class="mt-5 grid gap-3" onsubmit={(event) => { event.preventDefault(); sendWhatsApp(); }}>
              <Input label="Destinatario" bind:value={whatsappForm.phone} placeholder="+34 600 111 222" required />
              <label class="text-sm"><span class="mb-1 block font-medium text-[var(--color-muted)]">Mensaje</span><textarea class="field min-h-28 w-full" maxlength="4000" bind:value={whatsappForm.message} required></textarea></label>
              <label class="flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] p-3 text-sm text-amber-100">
                <input class="mt-1" type="checkbox" bind:checked={whatsappForm.confirmed} />
                <span>Confirmo el envío de este mensaje desde el WhatsApp de la empresa.</span>
              </label>
              <div><Button type="submit" disabled={whatsappBusy || !whatsappForm.confirmed}>{whatsappBusy ? "Enviando…" : "Enviar WhatsApp"}</Button></div>
            </form>
          {/if}

          {#if whatsappError}
            <p class="mt-4 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-sm text-rose-200" role="alert">{whatsappError}</p>
          {/if}
          <div class="mt-4 rounded-xl border border-[var(--color-border)] bg-black/20 px-3 py-2 text-xs text-[var(--color-muted)]">
            <strong class="text-[var(--color-text)]">Última traza del webhook:</strong>
            {#if whatsappStatus?.webhook_trace}
              {whatsappStatus.webhook_trace.at || "sin fecha"} · {whatsappStatus.webhook_trace.state || "desconocido"}{whatsappStatus.webhook_trace.event ? ` · ${whatsappStatus.webhook_trace.event}` : ""}{whatsappStatus.webhook_trace.reason ? ` · ${whatsappStatus.webhook_trace.reason}` : ""}{whatsappStatus.webhook_trace.error ? ` · ${whatsappStatus.webhook_trace.error}` : ""}
            {:else}
              No se ha recibido ningún evento firmado desde el último arranque.
            {/if}
          </div>
          <p class="mt-4 text-[11px] text-[var(--color-muted-dim)]">Integración autohospedada mediante GOWA/WhatsApp Web. No usar para campañas masivas; WhatsApp puede cerrar sesiones o limitar números.</p>
        </Card>
      {:else if activeSection === "tienda"}
        <Card
          lift={false}
          class="relative overflow-hidden border border-[var(--color-border)] !p-5"
        >
          <div
            class="pointer-events-none absolute -left-6 -bottom-6 h-24 w-24 rounded-full bg-fuchsia-500/10 blur-2xl"
          ></div>
          <div class="relative w-full">
            <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div>
                <p class="section-label mb-1">Empresa activa</p>
                <h2 class="text-lg font-semibold text-[var(--color-text)]">{activeMeta.title}</h2>
                <p class="mt-1 text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>
              </div>
              <div class="flex flex-wrap gap-2">
                {#if $isAdmin}<Button variant="secondary" onclick={openCreateCompany}>+ Nueva empresa</Button>{/if}
                <Button onclick={save} data-ajustes-save>Guardar ajustes</Button>
              </div>
            </div>
            {#if $activeCompany}
              <div class="mt-5 rounded-xl border border-cyan-400/20 bg-cyan-400/[0.05] p-4">
                <p class="section-label mb-1 !text-cyan-300/80">Identidad y datos fiscales</p>
                <div class="mt-3 flex items-center gap-3">
                  {#if $activeCompany.logo_data_url}
                    <img src={$activeCompany.logo_data_url} alt="Logo de {$activeCompany.trade_name}" class="company-logo-frame h-14 w-14 rounded-xl object-contain" />
                  {:else}
                    <img src="/logo-mark.svg" alt="Hexa" class="company-logo-frame h-14 w-14 rounded-xl object-contain" />
                  {/if}
                  <div class="min-w-0">
                    <p class="font-medium text-[var(--color-text)]">{$activeCompany.legal_name}</p>
                    <p class="mt-1 text-sm text-[var(--color-muted)]">NIF: {$activeCompany.nif || "Sin configurar"} · Nombre comercial: {$activeCompany.trade_name}</p>
                  </div>
                </div>
                {#if $isAdmin}
                  <div class="mt-4 flex flex-wrap items-center gap-2">
                    <label class="inline-flex cursor-pointer items-center rounded-lg border border-cyan-300/25 px-3 py-2 text-xs font-semibold text-cyan-100 transition hover:bg-cyan-300/10 {companyLogoBusy ? 'pointer-events-none opacity-50' : ''}">
                      {companyLogoBusy ? "Guardando…" : ($activeCompany.logo_data_url ? "Cambiar logo" : "Subir logo")}
                      <input class="sr-only" type="file" accept="image/png,image/jpeg,image/webp" onchange={(event) => handleCompanyLogo(event.currentTarget.files?.[0])} />
                    </label>
                    {#if $activeCompany.logo_data_url}
                      <button type="button" class="rounded-lg border border-rose-300/20 px-3 py-2 text-xs text-rose-200 transition hover:bg-rose-500/10" disabled={companyLogoBusy} onclick={removeCompanyLogo}>Quitar</button>
                    {/if}
                  </div>
                  <p class="mt-2 text-[11px] text-[var(--color-muted-dim)]">PNG, JPG o WebP · máximo 1 MB. Se mostrará en la recepción pública de documentos y en el selector de empresa.</p>
                  {#if companyLogoError}<p class="mt-2 text-xs text-rose-200" role="alert">{companyLogoError}</p>{/if}
                {/if}
                <div class="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                  <Input label="Nombre legal / razón social" bind:value={companyForm.legal_name} />
                  <Input label="Nombre comercial" bind:value={companyForm.trade_name} />
                  <Input label="NIF / CIF" bind:value={companyForm.nif} placeholder="B12345678 o 12345678A" />
                  <Select label="Tipo de empresa" bind:value={companyForm.kind} options={[{ value: "software_studio", label: "Dev · estudio de desarrollo" }, { value: "retail_secondhand", label: "Tienda · comercio" }, { value: "generic", label: "Otra actividad" }]} />
                  <Select label="Tipo de entidad" bind:value={companyForm.entity_type} options={[{ value: "autonomo", label: "Autónomo / persona física" }, { value: "sl", label: "Sociedad limitada (SL)" }, { value: "sa", label: "Sociedad anónima (SA)" }, { value: "cooperativa", label: "Cooperativa" }, { value: "otra", label: "Otra" }]} />
                  <Select label="IVA por defecto" bind:value={defaultVatStr} options={VAT_RATES.map((r) => ({ value: String(r), label: vatLabel(r) }))} />
                  <Input label="Dirección fiscal" bind:value={companyForm.address} />
                  <Input label="Código postal" bind:value={companyForm.postal_code} />
                  <Input label="Municipio" bind:value={companyForm.city} />
                  <Input label="Provincia" bind:value={companyForm.province} />
                  <Input label="País" bind:value={companyForm.country} />
                  <Input label="Email de empresa" type="email" bind:value={companyForm.email} />
                  <Input label="Teléfono de empresa" type="tel" bind:value={companyForm.phone} />
                </div>
                <div class="mt-4 flex flex-wrap items-center gap-3">
                  <Button onclick={saveCompanyProfile} disabled={companyBusy}>{companyBusy ? "Guardando…" : "Guardar datos de empresa"}</Button>
                  {#if companyError}<p class="text-xs text-rose-200" role="alert">{companyError}</p>{/if}
                </div>
                <p class="mt-3 text-xs text-[var(--color-muted-dim)]">Estos datos se toman automáticamente de la empresa activa y aparecen en las facturas y documentos públicos.</p>
              </div>
            {/if}
            <p class="mt-4 text-xs text-[var(--color-muted-dim)]">
              Los cambios de nombre e IVA no se aplican hasta pulsar «Guardar ajustes».
            </p>
          </div>
        </Card>
      {:else if activeSection === "fiscal" && $isAdmin}
        <FiscalSettings />
      {:else if activeSection === "equipo" && $isAdmin}
        <Card lift={false} class="border border-[var(--color-border)] !p-0">
          <div
            class="flex flex-col gap-3 border-b border-[var(--color-border)] px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
          >
            <div>
              <p class="section-label mb-1">Equipo</p>
              <h2 class="text-lg font-semibold text-[var(--color-text)]">{activeMeta.title}</h2>
              <p class="mt-1 text-sm text-[var(--color-muted)]">
                Al crear un usuario se genera una contraseña temporal de {TEMP_PASSWORD_LENGTH}
                caracteres (24 h).
              </p>
            </div>
            <Button onclick={openCreateUser}>+ Usuario</Button>
          </div>
          {#if users.length === 0}
            <p class="px-5 py-8 text-center text-sm text-[var(--color-muted-dim)]">
              No hay usuarios listados.
            </p>
          {:else}
            <ul class="divide-y divide-white/[0.04]">
              {#each users as u}
                <li
                  class="flex flex-col gap-3 px-5 py-3.5 transition hover:bg-purple-500/[0.04] sm:flex-row sm:items-center sm:justify-between"
                >
                  <div class="flex min-w-0 items-center gap-3">
                    {#if u.avatar_data_url}
                      <img src={u.avatar_data_url} alt="Foto de {u.display_name}" class="h-9 w-9 shrink-0 rounded-full border border-purple-400/30 object-cover" />
                    {:else}<div
                      class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-purple-400/30 bg-purple-500/15 text-sm font-semibold text-[var(--color-purple-bright)]"
                    >
                      {(u.display_name || u.username || "?").slice(0, 1).toUpperCase()}
                    </div>{/if}
                    <div class="min-w-0">
                      <p class="font-medium text-[var(--color-text)]">
                        {u.display_name}
                        {#if !u.active}
                          <Badge tone="danger">inactivo</Badge>
                        {/if}
                        {#if u.must_change_password}
                          <Badge tone="warn">temp</Badge>
                        {/if}
                      </p>
                      <p class="text-xs text-[var(--color-muted-dim)]">
                        @{u.username} · <span class="capitalize">{u.role}</span>{u.phone ? ` · ${u.phone}` : " · Sin teléfono"}
                      </p>
                    </div>
                  </div>
                  <div class="flex flex-wrap gap-1.5 sm:justify-end">
                    <Button
                      variant="ghost"
                      class="!px-2.5 !py-1.5 text-xs"
                      onclick={() => openEditUser(u)}
                    >
                      Editar
                    </Button>
                    <Button
                      variant="secondary"
                      class="!px-2.5 !py-1.5 text-xs"
                      onclick={() => regenTemp(u)}
                    >
                      Nueva temp
                    </Button>
                  </div>
                </li>
              {/each}
            </ul>
          {/if}
        </Card>
      {:else if activeSection === "ia"}
        <Card
          lift={false}
          class="relative overflow-hidden border border-[var(--color-border-strong)] !p-5 glow-purple"
        >
          <div
            class="pointer-events-none absolute right-0 top-0 h-32 w-48 rounded-full bg-purple-500/15 blur-3xl"
          ></div>
          <div class="relative">
            <div class="mb-4 flex flex-wrap items-start justify-between gap-3">
              <div>
                <p class="section-label mb-1">Inteligencia artificial</p>
                <h2 class="text-lg font-semibold text-radiant-bright">{activeMeta.title}</h2>
                <p class="mt-1 text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <Badge tone={!health?.ok ? "danger" : isConfiguredModelAvailable() ? "ok" : "warn"}>
                  {!health?.ok ? "Offline" : isConfiguredModelAvailable() ? "Modelo conectado" : "Servidor conectado · modelo no disponible"}
                </Badge>
                <Button onclick={save} data-ajustes-save>Guardar ajustes</Button>
              </div>
            </div>

            <div class="mb-4 max-w-md">
              <Select
                label="Proveedor de IA"
                bind:value={settings.ai_provider}
                options={[
                  { value: "auto", label: "Automático (ChatGPT OAuth → OpenAI API → Ollama)" },
                  { value: "openai_oauth", label: "ChatGPT OAuth (tu suscripción)" },
                  { value: "openai", label: "OpenAI API (clave API)" },
                  { value: "ollama", label: "Ollama local / remoto" },
                ]}
              />
            </div>

            <div class="mb-4 rounded-2xl border border-purple-400/25 bg-purple-500/[0.06] p-4" data-openai-oauth-panel>
              <div class="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p class="section-label">ChatGPT OAuth · tu suscripción</p>
                  <p class="mt-1 text-xs text-[var(--color-muted)]">
                    Inicia sesión con tu cuenta de OpenAI (PKCE + OIDC) sin pegar claves API. Usa el límite incluido en tu suscripción ChatGPT.
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-1.5">
                  {#if openaiOAuth?.public_enabled === false}
                    <span data-openai-oauth-public-badge>
                      <Badge tone="warn">Pausado en dominio público</Badge>
                    </span>
                  {/if}
                  <Badge tone={openaiOAuth?.connected ? "ok" : "warn"}>
                    {openaiOAuth?.connected ? `Conectado${openaiOAuth.account_email ? ` · ${openaiOAuth.account_email}` : ""}` : "Sin conectar"}
                  </Badge>
                </div>
              </div>

              <div class="flex flex-wrap items-center gap-2">
                <Button
                  variant="ai"
                  onclick={connectChatGptOAuth}
                  disabled={openaiOAuthBusy || openaiOAuth?.public_enabled === false || openaiOAuth?.mode === "needs_client_id" || openaiOAuth?.encryption_key_configured === false}
                  data-openai-oauth-connect
                >
                  {openaiOAuthBusy ? "Conectando…" : openaiOAuth?.connected ? "Reconectar con ChatGPT" : "Continuar con ChatGPT"}
                </Button>
                {#if openaiOAuth?.connected}
                  <Button
                    variant="secondary"
                    onclick={disconnectChatGptOAuth}
                    disabled={openaiOAuthBusy}
                    data-openai-oauth-disconnect
                  >
                    Desconectar
                  </Button>
                {/if}
              </div>

              {#if openaiOAuth?.public_enabled === false}
                <p class="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-100/90" data-openai-oauth-public-paused>
                  {openaiOAuth.public_pause_reason || "Sign in with ChatGPT (OAuth) está pausado temporalmente en dominios públicos hasta confirmar la aprobación de la app OAuth por OpenAI. Usa OPENAI_API_KEY u Ollama como alternativa."}
                </p>
              {/if}

              {#if openaiOAuth?.connected && !openaiOAuth.has_direct_plan_scope}
                <p class="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-100/90">
                  La sesión conectada no incluye el permiso <code class="text-amber-50">chatgpt.tokens.use.direct</code>. Reconecta para autorizar el uso directo de tu suscripción.
                </p>
              {/if}

              {#if openaiOAuth && !openaiOAuth.encryption_key_configured}
                <p class="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-100/90">
                  Falta el secreto de cifrado <code class="text-amber-50">HEXA_MASTER_ENCRYPTION_KEY</code> (o <code class="text-amber-50">OPENAI_OAUTH_ENCRYPTION_KEY</code>) en el servidor / Worker para almacenar tokens OAuth cifrados.
                </p>
              {/if}

              {#if openaiOAuth?.mode === "needs_client_id"}
                <div class="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100/90 space-y-1">
                  <p>
                    En un dominio HTTPS público necesitas un <strong>Client ID OAuth</strong> registrado en <code class="text-amber-50">platform.openai.com</code> → <em>OAuth apps</em> (en <code class="text-amber-50">localhost</code> es automático).
                  </p>
                  <p class="text-amber-100/80">
                    URL de callback requerida: <code class="break-all text-amber-50">{openaiOAuth.redirect_uri}</code>
                  </p>
                </div>
              {:else if openaiOAuth?.redirect_uri}
                <p class="mt-3 text-[11px] text-[var(--color-muted-dim)]">
                  Callback OAuth: <code class="break-all text-[var(--color-muted)]">{openaiOAuth.redirect_uri}</code>
                </p>
              {/if}

              <div class="mt-3 max-w-md">
                <Input
                  label="Client ID OAuth de OpenAI"
                  bind:value={settings.openai_oauth_client_id}
                  placeholder="oaiapp_... (automático en localhost)"
                />
              </div>

              <div class="mt-3 rounded-xl border border-[var(--color-border)] bg-black/25 px-3 py-2.5 text-[11px] leading-relaxed text-[var(--color-muted)]" data-openai-oauth-privacy>
                <p class="font-medium text-[var(--color-text)]">Privacidad, consentimiento y uso de tu suscripción</p>
                <p class="mt-1">
                  Tu vínculo con ChatGPT es individual por usuario del CRM (validado por identidad OIDC) y nunca se comparte entre usuarios. Las credenciales y el <code class="text-[var(--color-text)]">id_token</code> se almacenan cifrados con AES-256-GCM en el servidor; al conectar autorizas enviar las consultas del asistente y el contexto de la empresa activa a OpenAI (<code class="text-[var(--color-text)]">store: false</code>) y puedes revocar el acceso en cualquier momento pulsando <strong>Desconectar</strong>.
                </p>
                <div class="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  <a
                    href="https://chatgpt.com/#settings"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-[var(--color-purple-bright)] underline decoration-purple-400/40 underline-offset-2 hover:text-purple-200"
                  >
                    Consultar uso y límites en ChatGPT
                  </a>
                  <a
                    href="https://openai.com/policies/sign-in-with-chatgpt-terms/"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-[var(--color-purple-bright)] underline decoration-purple-400/40 underline-offset-2 hover:text-purple-200"
                  >
                    Términos de Sign in with ChatGPT
                  </a>
                  <a
                    href="https://developers.openai.com/siwc/token-sharing-open-source/sign-in"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-[var(--color-purple-bright)] underline decoration-purple-400/40 underline-offset-2 hover:text-purple-200"
                  >
                    Guía técnica SIWC de OpenAI
                  </a>
                </div>
              </div>

              {#if openaiOAuthError}
                <p class="mt-3 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200/90">
                  {openaiOAuthError}
                </p>
              {/if}
            </div>

            <div class="rounded-2xl border border-[var(--color-border)] bg-black/20 p-4">
              <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p class="section-label">OpenAI · modelo y clave API opcional</p>
                <Badge tone={health?.openai_key_configured ? "ok" : "warn"}>
                  {health?.openai_key_configured ? "OPENAI_API_KEY activa en el servidor" : "Clave API no configurada"}
                </Badge>
              </div>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Input label="Modelo OpenAI" bind:value={settings.openai_model} placeholder={DEFAULT_OPENAI_MODEL} />
                <Input label="URL base OpenAI" bind:value={settings.openai_base_url} placeholder={DEFAULT_OPENAI_BASE_URL} />
              </div>

              {#if health?.openai_key_configured}
                <p class="mt-3 text-xs text-emerald-200/90">
                  Clave <code class="text-emerald-100">OPENAI_API_KEY</code> detectada como respaldo en el servidor.
                </p>
              {:else}
                <p class="mt-3 text-xs text-[var(--color-muted)]">
                  Solo necesaria si prefieres usar clave API en lugar de OAuth. Guárdala en los secretos del servidor (<code class="text-[var(--color-text)]">OPENAI_API_KEY</code>).
                </p>
              {/if}

              {#if (health?.provider === "openai" || health?.provider === "openai_oauth") && !health.ok && health.error}
                <p class="mt-2 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200/90">
                  {health.error}
                </p>
              {/if}

              <p class="section-label mt-4 mb-2 !normal-case !tracking-wide">Modelos OpenAI</p>
              <div class="flex flex-wrap gap-2">
                {#each ((health?.provider === "openai" || health?.provider === "openai_oauth") && health.models.length ? health.models : RECOMMENDED_OPENAI_MODELS).slice(0, 12) as m}
                  <button
                    type="button"
                    class="rounded-full border px-3 py-1.5 text-xs transition {settings.openai_model === m
                      ? 'border-purple-400/50 bg-purple-500/20 text-[var(--color-purple-bright)] shadow-[0_0_16px_rgba(168,85,247,0.25)]'
                      : 'border-[var(--color-border)] bg-black/30 text-[var(--color-muted)] hover:border-purple-400/40 hover:text-[var(--color-purple-bright)]'}"
                    onclick={() => selectOpenAiModel(m)}
                  >
                    {m}
                  </button>
                {/each}
              </div>
            </div>

            <div class="mt-4 rounded-2xl border border-[var(--color-border)] bg-black/20 p-4">
              <p class="section-label mb-3">Ollama local / túnel</p>
              <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Input label="URL de Ollama" bind:value={settings.ollama_url} />
                <Input label="Modelo" bind:value={settings.ollama_model} placeholder="qwen3.5:4b" />
              </div>
              {#if health?.provider !== "openai" && health?.provider !== "openai_oauth" && health?.models?.length}
                <p class="mt-3 text-xs text-[var(--color-muted)]">La lectura de tickets e imágenes usa automáticamente <strong class="text-purple-200">llama3.2-vision</strong>; el campo “Modelo” corresponde al asistente de texto.</p>
                <p class="section-label mt-4 mb-2 !normal-case !tracking-wide">Modelos detectados</p>
                <div class="flex flex-wrap gap-2">
                  {#each health.models.slice(0, 16) as m}
                    <button
                      type="button"
                      class="rounded-full border px-3 py-1.5 text-xs transition {settings.ollama_model ===
                      m
                        ? 'border-purple-400/50 bg-purple-500/20 text-[var(--color-purple-bright)] shadow-[0_0_16px_rgba(168,85,247,0.25)]'
                        : 'border-[var(--color-border)] bg-black/30 text-[var(--color-muted)] hover:border-purple-400/40 hover:text-[var(--color-purple-bright)]'}"
                      onclick={() => selectModel(m)}
                    >
                      {m}
                    </button>
                  {/each}
                </div>
              {:else if health && !health.ok && health.provider !== "openai" && health.provider !== "openai_oauth"}
                <p
                  class="mt-4 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3 py-2 text-xs text-rose-200/90"
                >
                  {health.error || "Ollama no responde en esta URL."} Arranca
                  <code class="text-rose-100">ollama serve</code>
                  o revisa la dirección.
                </p>
              {/if}
            </div>
          </div>
        </Card>
      {:else if activeSection === "orca" && $isAdmin}
        <Card lift={false} class="relative overflow-hidden border border-cyan-400/25 !p-5" data-orca-settings>
          <div class="pointer-events-none absolute -right-12 -top-12 h-40 w-40 rounded-full bg-cyan-500/10 blur-3xl"></div>
          <div class="relative">
            <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
              <div>
                <p class="section-label mb-1">Automatización local</p>
                <h2 class="text-lg font-semibold text-radiant-bright">{activeMeta.title}</h2>
                <p class="mt-1 max-w-2xl text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>
              </div>
              <Badge tone={supportsOrcaWorker() ? "ok" : "warn"}>
                {usesLocalOrcaBridge() ? "Puente local" : supportsOrcaWorker() ? "Cola central" : "No compatible"}
              </Badge>
            </div>

            {#if !supportsOrcaWorker()}
              <div class="mb-5 rounded-xl border border-amber-400/25 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                <p class="font-medium">El worker no está disponible en esta plataforma.</p>
                <p class="mt-1 text-xs text-amber-100/75">Usa la versión web; localStorage se conecta mediante un puente emparejado y PostgreSQL mediante la cola RPC.</p>
              </div>
            {/if}

            <div class="grid gap-3 md:grid-cols-2">
              <Input label="URL de Hexa CRM" bind:value={orcaConfig.crm_url} placeholder="https://crm.example.com" />
              <Input label="Ruta local del repositorio" bind:value={orcaConfig.repo_path} placeholder="/Users/tu_usuario/proyectos/hexa-crm" />
              <Input label="Rama base" bind:value={orcaConfig.base_branch} placeholder="dev" />
              <Input label="Intervalo de consulta (ms)" type="number" min="2000" bind:value={orcaConfig.poll_ms} />
              {#if usesLocalOrcaBridge()}
                <Input label="URL del puente local" bind:value={orcaConfig.bridge_url} placeholder="http://127.0.0.1:4765" />
                <div class="flex items-end gap-2">
                  <Input label="Clave de emparejamiento" type="password" bind:value={orcaBridgeToken} placeholder="Genera una clave local" class="min-w-0 flex-1" />
                  <Button variant="secondary" onclick={generateOrcaBridgeToken}>Generar</Button>
                </div>
              {/if}
            </div>

            <div class="mt-4 grid gap-3 sm:grid-cols-2">
              <div class="rounded-xl border border-[var(--color-border)] bg-black/20 p-3">
                <p class="text-xs font-medium text-[var(--color-text)]">Empresa activa</p>
                <p class="mt-1 font-mono text-sm text-cyan-200">{usesLocalOrcaBridge() ? "Datos de este navegador" : ($session.activeCompanyId ?? "Sin empresa")}</p>
                <p class="mt-1 text-[11px] text-[var(--color-muted-dim)]">{usesLocalOrcaBridge() ? "La página sincroniza el resultado con localStorage." : "El worker solo reclamará tareas de esta empresa."}</p>
              </div>
              <div class="rounded-xl border border-[var(--color-border)] bg-black/20 p-3">
                <p class="text-xs font-medium text-[var(--color-text)]">Credencial</p>
                <p class="mt-1 text-sm text-emerald-200">{usesLocalOrcaBridge() ? "Clave local emparejada" : "Sesión administrativa actual"}</p>
                <p class="mt-1 text-[11px] text-[var(--color-muted-dim)]">{usesLocalOrcaBridge() ? "La clave vive solo en sessionStorage y debe coincidir con el worker." : "El token no se guarda en esta configuración; solo se añade al comando al copiarlo."}</p>
              </div>
            </div>

            <div class="mt-4 rounded-xl border border-[var(--color-border)] bg-black/30 p-4">
              <p class="text-xs font-medium text-[var(--color-text)]">Comando generado</p>
              {#if usesLocalOrcaBridge()}
                <pre class="mt-2 overflow-x-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-[var(--color-muted)]">HEXA_ORCA_BRIDGE_TOKEN=&lt;CLAVE_EMPAREJAMIENTO&gt; \
HEXA_ORCA_BRIDGE_PORT=4765 \
HEXA_ORCA_REPO_PATH={orcaConfig.repo_path || "/ruta/hexa-crm"} \
npm run orca:worker</pre>
              {:else}
                <pre class="mt-2 overflow-x-auto whitespace-pre-wrap break-all text-[11px] leading-relaxed text-[var(--color-muted)]">HEXA_CRM_URL={orcaConfig.crm_url || "https://crm.example.com"} \
HEXA_CRM_AGENT_TOKEN=&lt;TOKEN_PRIVADO&gt; \
HEXA_ORCA_COMPANY_ID={$session.activeCompanyId ?? "..."} \
HEXA_ORCA_REPO_PATH={orcaConfig.repo_path || "/ruta/hexa-crm"} \
npm run orca:worker</pre>
              {/if}
            </div>

            <div class="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border)] pt-4">
              <p class="max-w-xl text-xs text-[var(--color-muted-dim)]">Ejecuta el comando en el equipo donde están Orca y el repositorio. El worker no hace push ni merge automáticamente.</p>
              <div class="flex flex-wrap gap-2">
                <Button variant="secondary" onclick={saveOrcaConfig}>Guardar en este equipo</Button>
                <Button variant="primary" onclick={copyOrcaCommand} disabled={!supportsOrcaWorker()}>Copiar y arrancar</Button>
              </div>
            </div>
          </div>
        </Card>
      {:else if activeSection === "plugins" && $isAdmin}
        <div>
          <div class="mb-4">
            <p class="section-label mb-1">Extensiones</p>
            <h2 class="text-lg font-semibold text-radiant-bright">{activeMeta.title}</h2>
            <p class="mt-1 text-sm text-[var(--color-muted)]">{activeMeta.hint}</p>
          </div>
          <PluginManager />
        </div>
      {:else if activeSection === "actualizaciones"}
        <div data-update-panel="github">
          <Card
            lift={false}
            class="relative overflow-hidden border border-[var(--color-border-strong)] !p-5 glow-purple"
          >
            <div
              class="pointer-events-none absolute -right-10 top-0 h-32 w-40 rounded-full bg-purple-500/15 blur-3xl"
            ></div>
            <div class="relative">
              <div class="mb-3 flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p class="section-label mb-1">Actualizaciones</p>
                  <h2 class="text-lg font-semibold text-radiant-bright">{activeMeta.title}</h2>
                  <p class="mt-1 text-sm text-[var(--color-muted)]">
                    Versión instalada:
                    <span class="font-mono text-[var(--color-purple-bright)]" data-app-version>
                      {appVersion}
                    </span>
                    · Canal: HEXA-NIX/hexa-crm Releases
                  </p>
                </div>
                {#if updateStatus}
                  <Badge
                    tone={updateStatus.kind === "update_available"
                      ? "warn"
                      : updateStatus.kind === "up_to_date"
                        ? "ok"
                        : "danger"}
                  >
                    {updateStatus.kind === "update_available"
                      ? "Disponible"
                      : updateStatus.kind === "up_to_date"
                        ? "Al día"
                        : "Error"}
                  </Badge>
                {/if}
              </div>

              {#if updateStatus}
                <p
                  class="mb-3 rounded-xl border border-[var(--color-border)] bg-black/30 px-3 py-2 text-sm text-[var(--color-muted)]"
                  data-update-status
                >
                  {updateStatus.message}
                  {#if updateStatus.latest_version && updateStatus.kind === "update_available"}
                    <span class="mt-1 block font-mono text-xs text-[var(--color-purple-bright)]">
                      Remoto: v{updateStatus.latest_version}
                    </span>
                  {/if}
                </p>
              {/if}

              {#if !api.isTauri()}
                <p
                  class="mb-3 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-100/90"
                  data-update-web-fallback
                >
                  Modo web: puedes comprobar releases y abrir GitHub, pero <strong>no</strong> se
                  instala un binario en el navegador. La actualización completa del empaquetado es
                  para la app de escritorio (Tauri).
                </p>
              {/if}

              <div class="flex flex-wrap gap-2">
                <Button onclick={onCheckUpdate} disabled={updateBusy}>
                  {updateBusy ? "Comprobando…" : "Buscar actualizaciones"}
                </Button>
                <Button
                  variant="secondary"
                  onclick={onApplyUpdate}
                  disabled={updateBusy || updateStatus?.kind !== "update_available"}
                >
                  {api.isTauri() ? "Descargar / instalar" : "Abrir descarga en GitHub"}
                </Button>
                <Button variant="ghost" onclick={openReleasesPage} disabled={updateBusy}>
                  Ver releases
                </Button>
              </div>
              <p class="mt-3 text-xs text-[var(--color-muted-dim)]">
                Al aplicar se abre la página o el asset de la release. Debes instalar y reiniciar; la
                app no se actualiza sola en segundo plano.
              </p>
            </div>
          </Card>
        </div>
      {:else if activeSection === "sistema"}
        <div class="space-y-4" data-ajustes-danger-zone>
          <Card lift={false} class="border border-[var(--color-border)] !p-5">
            <p class="section-label mb-1">Sistema</p>
            <h2 class="text-lg font-semibold text-[var(--color-text)]">Entorno y copias</h2>
            <p class="mt-1 mb-4 text-sm text-[var(--color-muted)]">
              Runtime:
              <span class="text-[var(--color-purple-bright)]">{runtimeMode}</span>
              · Documentación en
              <code class="text-xs text-[var(--color-muted)]">docs/BACKUP.md</code>
            </p>
            {#if $isAdmin}
              <div class="flex flex-wrap gap-2">
                <Button variant="secondary" onclick={exportBackup}>Exportar copia</Button>
              </div>
              <p class="mt-3 text-xs text-[var(--color-muted-dim)]">
                {#if settings.last_backup_at}
                  Última copia: {new Date(settings.last_backup_at).toLocaleString("es-ES")}.
                {:else}
                  Aún no hay una copia registrada. Descarga un JSON con los datos de la instancia.
                {/if}
              </p>
              {#if !api.isTauri()}
                <div class="mt-5 border-t border-[var(--color-border)] pt-4">
                  <p class="text-sm font-medium text-[var(--color-text)]">Restaurar una copia</p>
                  <p class="mt-1 text-xs text-[var(--color-muted)]">
                    Primero comprobamos el checksum y te mostramos la fecha; nada se restaura al seleccionar el archivo.
                  </p>
                  <input
                    class="mt-3 block w-full text-xs text-[var(--color-muted)] file:mr-3 file:rounded-lg file:border-0 file:bg-purple-500/15 file:px-3 file:py-2 file:text-xs file:font-medium file:text-[var(--color-purple-bright)]"
                    type="file"
                    accept="application/json,.json"
                    onchange={inspectBackupFile}
                  />
                  {#if restorePreview}
                    <div class="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 p-3 text-xs text-amber-100">
                      <p class="font-medium">Copia válida · {new Date(restorePreview.created_at).toLocaleString("es-ES")}</p>
                      <p class="mt-1 break-all text-amber-100/70">Checksum: {restorePreview.checksum}</p>
                      <Button class="mt-3" variant="danger" onclick={restoreBackup} disabled={restoreBusy}>
                        {restoreBusy ? "Restaurando…" : "Confirmar restauración"}
                      </Button>
                    </div>
                  {/if}
                </div>
              {/if}
            {:else}
              <p class="text-sm text-[var(--color-muted)]">
                Las copias de seguridad las gestiona un administrador.
              </p>
            {/if}
          </Card>

          {#if $isAdmin && !api.isTauri()}
            <Card
              lift={false}
              class="border border-rose-500/30 bg-rose-500/[0.06] !p-5"
              data-ajustes-danger-card
            >
              <p class="section-label mb-1 !text-rose-300/80">Zona de peligro</p>
              <h2 class="text-lg font-semibold text-rose-100">Restaurar demo</h2>
              <p class="mt-1 mb-4 text-sm text-rose-100/75">
                Borra los datos actuales de la instancia web y cierra la sesión. No se puede
                deshacer desde la app.
              </p>
              <Button variant="danger" onclick={resetDemo}>Restaurar demo</Button>
            </Card>
          {/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<Modal
  open={userModal}
  title={editingUser ? "Editar usuario" : "Nuevo usuario"}
  onclose={() => (userModal = false)}
>
  <form
    class="grid gap-3"
    onsubmit={(e) => {
      e.preventDefault();
      saveUser();
    }}
  >
    <Input label="Usuario (login)" bind:value={userForm.username} required />
    <Input label="Nombre visible" bind:value={userForm.display_name} required />
    <div
      class="rounded-xl border border-dashed p-3 transition {userAvatarDragActive ? 'border-purple-400 bg-purple-500/10' : 'border-[var(--color-border)]'}"
      role="group"
      aria-label="Subir foto de perfil"
      ondragenter={(event) => { event.preventDefault(); userAvatarDragActive = true; }}
      ondragover={(event) => { event.preventDefault(); userAvatarDragActive = true; }}
      ondragleave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) userAvatarDragActive = false; }}
      ondrop={dropUserAvatar}
      data-user-avatar-dropzone
    >
      <div class="flex items-center gap-3">
        {#if userForm.avatar_data_url}
          <img src={userForm.avatar_data_url} alt="Vista previa" class="h-16 w-16 shrink-0 rounded-full border border-white/10 object-cover" />
        {:else}
          <div class="grid h-16 w-16 shrink-0 place-items-center rounded-full border border-dashed border-[var(--color-border)] text-lg text-[var(--color-muted)]">{(userForm.display_name || userForm.username || "?").slice(0, 1).toUpperCase()}</div>
        {/if}
        <div class="space-y-2">
          <div>
            <p class="text-xs font-medium text-[var(--color-text)]">Foto de perfil</p>
            <p class="text-[11px] text-[var(--color-muted-dim)]">Arrastra aquí una foto o selecciónala. PNG, JPG o WebP, máximo 1 MB.</p>
          </div>
          <div class="flex flex-wrap gap-2">
            <label class="cursor-pointer rounded-lg border border-[var(--color-border)] px-3 py-2 text-xs hover:bg-white/5">Subir foto<input class="sr-only" type="file" accept="image/png,image/jpeg,image/webp" onchange={(event) => handleUserAvatar(event.currentTarget.files?.[0])} /></label>
            {#if userForm.avatar_data_url}<Button type="button" variant="ghost" onclick={() => (userForm.avatar_data_url = "")}>Quitar</Button>{/if}
          </div>
        </div>
      </div>
    </div>
    <Input label="Teléfono de WhatsApp" bind:value={userForm.phone} placeholder="+34 600 111 222" />
    <Select
      label="Rol"
      bind:value={roleStr}
      options={[
        { value: "admin", label: "Administrador" },
        { value: "cajero", label: "Cajero" },
        ...($activeCompany?.kind === "software_studio" ? [{ value: "cliente", label: "Cliente (portal)" }] : []),
      ]}
    />
    {#if roleStr === "cliente"}
      <Select
        label="Proyecto visible"
        bind:value={clientProjectStr}
        options={clientProjects.map((project) => ({ value: String(project.id), label: project.name }))}
        placeholder="Selecciona un proyecto"
      />
      <p class="text-xs text-[var(--color-muted)]">Podrá consultar este proyecto y conversar únicamente en sus solicitudes. Las tareas son de solo lectura.</p>
    {/if}
    {#if !editingUser}
      <p
        class="rounded-xl border border-purple-400/20 bg-purple-500/10 px-3 py-2 text-xs text-[var(--color-muted)]"
      >
        Se generará automáticamente una contraseña temporal de {TEMP_PASSWORD_LENGTH} caracteres. El
        usuario deberá cambiarla en su primer acceso (menos de 24 h).
      </p>
    {/if}
    {#if editingUser}
      <label class="flex items-center gap-2 text-sm text-[var(--color-muted)]">
        <input type="checkbox" bind:checked={userForm.active} />
        Activo
      </label>
    {/if}
    <div class="flex flex-wrap justify-end gap-2">
      <Button variant="ghost" type="button" onclick={() => (userModal = false)}>Cancelar</Button>
      <Button type="submit">Guardar</Button>
    </div>
  </form>
</Modal>

<CreateCompanyModal bind:open={createCompanyModal} />

<Modal open={tempModal} title="Contraseña temporal" onclose={() => (tempModal = false)}>
  <p class="mb-3 text-sm text-[var(--color-muted)]">
    Copia y entrega esta contraseña ahora. Solo se muestra una vez. Caduca en 24 h si no se cambia.
  </p>
  <code
    class="block break-all rounded-xl border border-purple-400/30 bg-black/40 px-3 py-3 text-center text-lg tracking-wider text-radiant-bright"
  >
    {createdTempPassword}
  </code>
  <div class="mt-4 flex flex-wrap justify-end gap-2">
    <Button variant="secondary" onclick={copyTemp}>Copiar</Button>
    <Button onclick={() => (tempModal = false)}>Hecho</Button>
  </div>
</Modal>
