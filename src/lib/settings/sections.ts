/**
 * Ajustes information architecture — categories by user mental model
 * (task / frequency / risk), not by technical stack.
 *
 * Order: personal → business → team → AI → plugins → updates → system/danger.
 */

export type AjustesSectionId =
  | "cuenta"
  | "whatsapp"
  | "tienda"
  | "fiscal"
  | "equipo"
  | "ia"
  | "orca"
  | "plugins"
  | "actualizaciones"
  | "sistema";

export type AjustesSectionDef = {
  id: AjustesSectionId;
  /** Short nav label (ES) */
  label: string;
  /** Panel title */
  title: string;
  /** One-line help under the title */
  hint: string;
  /** Only admins see this category in the nav */
  adminOnly: boolean;
  /** Destructive / rare actions live here */
  danger?: boolean;
  /** Show primary «Guardar ajustes» in this panel */
  hasSave?: boolean;
  /** Legacy section retained for old deep-links, but hidden from the rail. */
  hidden?: boolean;
};

/** Canonical catalog — single source for nav + tests. */
export const AJUSTES_SECTIONS: readonly AjustesSectionDef[] = [
  {
    id: "cuenta",
    label: "Cuenta",
    title: "Tu cuenta",
    hint: "Contraseña o PIN de la sesión actual. Solo te afecta a ti.",
    adminOnly: false,
  },
  {
    id: "whatsapp",
    label: "WhatsApp",
    title: "WhatsApp de la empresa",
    hint: "Vincula el teléfono de la empresa mediante QR y recibe documentos o envía avisos con confirmación.",
    adminOnly: false,
    hidden: true,
  },
  {
    id: "tienda",
    label: "Empresa",
    title: "Empresa y datos fiscales",
    hint: "Identidad, datos fiscales, contacto y marca de la empresa activa. Solo administradores.",
    adminOnly: true,
    hasSave: true,
  },
  {
    id: "fiscal",
    label: "Fiscalidad",
    title: "Configuración fiscal",
    hint: "Cuestionario de obligaciones y configuración de facturación de la empresa activa.",
    adminOnly: true,
  },
  {
    id: "equipo",
    label: "Equipo",
    title: "Usuarios",
    hint: "Quién puede entrar y con qué rol. Solo administradores.",
    adminOnly: true,
  },
  {
    id: "ia",
    label: "Asistente IA",
    title: "OpenAI y Ollama",
    hint: "Proveedor, modelo y conexión del asistente IA. Solo administradores.",
    adminOnly: true,
    hasSave: true,
  },
  {
    id: "orca",
    label: "Orca",
    title: "Ejecución de tareas",
    hint: "Configura el worker local que entrega tareas a Orca y devuelve su resultado a Hexa.",
    adminOnly: true,
  },
  {
    id: "plugins",
    label: "Plugins",
    title: "Integraciones",
    hint: "Activa y configura capacidades independientes para la empresa seleccionada.",
    adminOnly: true,
  },
  {
    id: "actualizaciones",
    label: "Actualizaciones",
    title: "Desde GitHub",
    hint: "Comprueba releases y abre la descarga. La app no se actualiza sola.",
    adminOnly: false,
  },
  {
    id: "sistema",
    label: "Sistema",
    title: "Sistema y copias",
    hint: "Runtime, copias de seguridad y acciones que pueden borrar datos.",
    adminOnly: false,
    danger: true,
  },
] as const;

export const DEFAULT_AJUSTES_SECTION: AjustesSectionId = "tienda";

export const AJUSTES_SECTION_STORAGE_KEY = "hexa-crm-ajustes-section";

/** Sections visible for this role (order preserved). */
export function visibleAjustesSections(isAdmin: boolean): AjustesSectionDef[] {
  return AJUSTES_SECTIONS.filter((s) => !s.hidden && (!s.adminOnly || isAdmin));
}

export function isAjustesSectionId(value: unknown): value is AjustesSectionId {
  return typeof value === "string" && AJUSTES_SECTIONS.some((s) => s.id === value);
}

/**
 * Resolve active section: prefer requested id if visible, else default, else first visible.
 */
export function resolveActiveSection(
  requested: string | null | undefined,
  isAdmin: boolean,
): AjustesSectionId {
  const visible = visibleAjustesSections(isAdmin);
  if (isAjustesSectionId(requested) && visible.some((s) => s.id === requested)) {
    return requested;
  }
  if (visible.some((s) => s.id === DEFAULT_AJUSTES_SECTION)) {
    return DEFAULT_AJUSTES_SECTION;
  }
  return visible[0]?.id ?? DEFAULT_AJUSTES_SECTION;
}

export function sectionById(id: AjustesSectionId): AjustesSectionDef {
  const found = AJUSTES_SECTIONS.find((s) => s.id === id);
  if (!found) throw new Error(`Unknown ajustes section: ${id}`);
  return found;
}
