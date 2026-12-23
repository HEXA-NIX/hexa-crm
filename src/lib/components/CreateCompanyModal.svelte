<script lang="ts">
  import Modal from "$lib/components/Modal.svelte";
  import Input from "$lib/components/Input.svelte";
  import Select from "$lib/components/Select.svelte";
  import Button from "$lib/components/Button.svelte";
  import { api } from "$lib/api/client";
  import type { Company, CompanyEntityType } from "$lib/types";
  import {
    activeCompany,
    session,
    setActiveCompanyLocal,
    setCompaniesLocal,
  } from "$lib/stores/session";
  import { showToast } from "$lib/stores/ui";

  let {
    open = $bindable(false),
    oncreated,
  }: {
    open?: boolean;
    oncreated?: (company: Company) => void | Promise<void>;
  } = $props();

  let busy = $state(false);
  let error = $state("");
  let form = $state<{
    legal_name: string;
    trade_name: string;
    nif: string;
    kind: Company["kind"];
    entity_type: CompanyEntityType;
  }>({
    legal_name: "",
    trade_name: "",
    nif: "",
    kind: "software_studio",
    entity_type: "otra",
  });

  let wasOpen = false;
  $effect(() => {
    if (open && !wasOpen) {
      form = {
        legal_name: "",
        trade_name: "",
        nif: "",
        kind: $activeCompany?.kind === "retail_secondhand" ? "retail_secondhand" : "software_studio",
        entity_type: "otra",
      };
      error = "";
    }
    wasOpen = open;
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!form.legal_name.trim() || !form.trade_name.trim()) {
      error = "Indica el nombre legal y el nombre comercial";
      return;
    }
    busy = true;
    error = "";
    try {
      const created = await api.createCompany({
        ...form,
        legal_name: form.legal_name.trim(),
        trade_name: form.trade_name.trim(),
      });
      await api.setActiveCompany(created.id);
      setCompaniesLocal(
        $session.companies.some((c) => c.id === created.id)
          ? $session.companies
          : [...$session.companies, created],
      );
      setActiveCompanyLocal(created);
      open = false;
      showToast(`Empresa ${created.trade_name} creada y activada`);
      await oncreated?.(created);
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "No se pudo crear la empresa";
    } finally {
      busy = false;
    }
  }
</script>

<Modal {open} title="Nueva empresa" onclose={() => (open = false)}>
  <form class="grid gap-3" onsubmit={submit}>
    <p class="text-sm text-[var(--color-muted)]">Crea una entidad legal independiente para gestionar sus proyectos, facturas e impuestos desde su propio espacio.</p>
    <Input label="Nombre legal / razón social" bind:value={form.legal_name} required />
    <Input label="Nombre comercial" bind:value={form.trade_name} required />
    <Input label="NIF / CIF" bind:value={form.nif} placeholder="B12345678 o 12345678A" />
    <Select
      label="Tipo de empresa"
      bind:value={form.kind}
      options={[
        { value: "software_studio", label: "Dev · estudio de desarrollo" },
        { value: "retail_secondhand", label: "Tienda · comercio" },
        { value: "generic", label: "Otra actividad" },
      ]}
    />
    <Select
      label="Tipo de entidad"
      bind:value={form.entity_type}
      options={[
        { value: "autonomo", label: "Autónomo / persona física" },
        { value: "sl", label: "Sociedad limitada (SL)" },
        { value: "sa", label: "Sociedad anónima (SA)" },
        { value: "cooperativa", label: "Cooperativa" },
        { value: "otra", label: "Otra" },
      ]}
    />
    {#if error}<p class="text-xs text-rose-200" role="alert">{error}</p>{/if}
    <div class="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="ghost" onclick={() => (open = false)}>Cancelar</Button>
      <Button type="submit" disabled={busy}>{busy ? "Creando…" : "Crear y activar"}</Button>
    </div>
  </form>
</Modal>
