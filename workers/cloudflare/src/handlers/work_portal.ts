import { normalizeProjectManagement } from "../../../../src/lib/projects/management";
import {
  normalizeProjectBrief,
  normalizeProjectPrd,
  normalizeTechStack,
} from "../../../../src/lib/projects/project-brief";
import {
  normalizeProjectDocuments,
  validateProjectDocuments,
} from "../../../../src/lib/projects/project-documents";
import { validateProjectLogo } from "../../../../src/lib/projects/project-logo";
import type {
  ClientPortalInvoice,
  ClientPortalProject,
  ClientPortalTask,
  UserRole,
  WorkCategory,
  WorkItem,
  WorkItemFilters,
  WorkItemInput,
  WorkMember,
  WorkPriority,
  WorkProject,
  WorkProjectInput,
  WorkProjectRequest,
  WorkReviewMessage,
  WorkStatus,
} from "../../../../src/lib/types";
import {
  canUserAccessCompany,
  chunkArray,
  collectAllKeysetPages,
  decodeCursor,
  encodeCursor,
  hex,
  HttpError,
  MAX_PAGE_LIMIT,
  type PaginatedResult,
  parseJsonArray,
  parseJsonObject,
  parsePaginationArgs,
  requireActiveCompany,
  requireAdmin,
  requireAdminCategoryManagement,
  requireAdminProjectManagement,
  toIso,
} from "../db";
import {
  gowaDeviceId,
  gowaSendText,
  gowaStatus,
  normalizeWhatsAppPhone,
} from "../lib/gowa";
import type { D1Database, D1PreparedStatement, Env, RpcContext } from "../types";

const WORK_PROJECT_COLUMNS = `id, uid, company_id, project_type, client_company_id, task_company_id,
  customer_id, value_cents, monthly_estimate_cents, revenue_target_date, documents, requests,
  prd, tech_stack, brief, management, logo_data_url, name, description, status,
  start_date, target_date, created_by, created_at, updated_at`;

export const WORK_PORTAL_COMMANDS: ReadonlySet<string> = new Set([
  "list_work_projects",
  "get_work_project",
  "upsert_work_project",
  "archive_work_project",
  "delete_project_work_items",
  "list_work_items",
  "upsert_work_item",
  "submit_task_for_client_validation",
  "archive_work_item",
  "list_work_categories",
  "upsert_work_category",
  "rename_work_category",
  "merge_work_category",
  "merge_work_categories",
  "archive_work_category",
  "list_work_members",
  "capture_dashboard_alert",
  "portal_list_projects",
  "portal_get_project",
  "portal_create_request",
  "portal_add_request_message",
  "portal_validate_task",
]);

function randomHex(byteLength = 12): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

function formatWorkProject(row: Record<string, unknown>): WorkProject {
  const rawType = String(row.project_type ?? "");
  const projectType: WorkProject["project_type"] =
    rawType === "own" || rawType === "client" || rawType === "internal"
      ? rawType
      : row.customer_id == null
        ? "own"
        : "client";
  const documents = parseJsonArray<WorkProject["documents"][number]>(row.documents, []);
  const requests = parseJsonArray<WorkProjectRequest>(row.requests, []);
  const techStackRaw = parseJsonArray<string>(row.tech_stack, []);
  const briefRaw = parseJsonObject(row.brief, {});
  const managementRaw = parseJsonObject(row.management, {});
  const rawStatus = String(row.status ?? "planned");
  const status: WorkProject["status"] =
    rawStatus === "active" ||
    rawStatus === "paused" ||
    rawStatus === "done" ||
    rawStatus === "archived"
      ? rawStatus
      : "planned";

  return {
    id: Number(row.id),
    uid: String(row.uid ?? ""),
    company_id: Number(row.company_id),
    project_type: projectType,
    client_company_id: row.client_company_id == null ? null : Number(row.client_company_id),
    task_company_id: row.task_company_id == null ? Number(row.company_id) : Number(row.task_company_id),
    customer_id: row.customer_id == null ? null : Number(row.customer_id),
    value_cents: Number(row.value_cents ?? 0),
    monthly_estimate_cents: Number(row.monthly_estimate_cents ?? 0),
    revenue_target_date: row.revenue_target_date ? toIso(row.revenue_target_date) || null : null,
    revenue_milestones: [],
    documents,
    requests,
    prd: normalizeProjectPrd(row.prd),
    tech_stack: normalizeTechStack(techStackRaw),
    brief: normalizeProjectBrief(briefRaw, techStackRaw),
    management: normalizeProjectManagement(managementRaw),
    logo_data_url: String(row.logo_data_url ?? ""),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    status,
    start_date: row.start_date ? toIso(row.start_date) || null : null,
    target_date: row.target_date ? toIso(row.target_date) || null : null,
    created_by: Number(row.created_by),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

async function attachProjectRevenueMilestones(
  db: D1Database,
  projects: WorkProject[],
): Promise<WorkProject[]> {
  if (projects.length === 0) return projects;
  const ownerCompanyIds = Array.from(new Set(projects.map((p) => p.company_id)));
  const byProject = new Map<number, WorkProject["revenue_milestones"]>();

  for (const chunk of chunkArray(ownerCompanyIds, 50)) {
    const placeholders = chunk.map(() => "?").join(", ");
    let afterMonth = "";
    let afterId = 0;
    while (true) {
      const rows = await db
        .prepare(
          `SELECT id, project_id, amount_cents, target_month
           FROM work_project_revenue_milestones
           WHERE company_id IN (${placeholders})
             AND (target_month > ? OR (target_month = ? AND id > ?))
           ORDER BY target_month ASC, id ASC
           LIMIT ?`,
        )
        .bind(...chunk, afterMonth, afterMonth, afterId, MAX_PAGE_LIMIT)
        .all<{ id: number; project_id: number; amount_cents: number; target_month: string }>();
      for (const row of rows.results) {
        const pid = Number(row.project_id);
        const entries = byProject.get(pid) ?? [];
        entries.push({
          id: Number(row.id),
          amount_cents: Number(row.amount_cents),
          target_month: String(row.target_month),
        });
        byProject.set(pid, entries);
      }
      if (rows.results.length < MAX_PAGE_LIMIT) break;
      const last = rows.results[rows.results.length - 1]!;
      const nextMonth = String(last.target_month ?? "");
      const nextId = Number(last.id ?? 0);
      if (nextMonth === afterMonth && nextId <= afterId) break;
      afterMonth = nextMonth;
      afterId = nextId;
    }
  }

  return projects.map((project) => ({
    ...project,
    revenue_milestones: byProject.get(project.id) ?? [],
  }));
}

function formatWorkCategory(row: Record<string, unknown>): WorkCategory {
  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    name: String(row.name ?? ""),
    normalized_name: String(row.normalized_name ?? ""),
    color: String(row.color ?? "#6b7280"),
    archived_at: row.archived_at ? toIso(row.archived_at) || null : null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function formatWorkItem(row: Record<string, unknown>): WorkItem {
  const reviewMessages = parseJsonArray<WorkReviewMessage>(row.review_messages, []);
  const categoryName = row.category_name ? String(row.category_name) : null;

  return {
    id: Number(row.id),
    company_id: Number(row.company_id),
    parent_id: row.parent_id == null ? null : Number(row.parent_id),
    category_id: row.category_id == null ? null : Number(row.category_id),
    project_id: row.project_id == null ? null : Number(row.project_id),
    assignee_id: row.assignee_id == null ? null : Number(row.assignee_id),
    created_by: Number(row.created_by),
    title: String(row.title ?? ""),
    description: String(row.description ?? ""),
    type: String(row.type ?? "task") as WorkItem["type"],
    status: String(row.status ?? "inbox") as WorkStatus,
    priority: String(row.priority ?? "normal") as WorkPriority,
    start_date: row.start_date ? toIso(row.start_date) || null : null,
    due_date: row.due_date ? toIso(row.due_date) || null : null,
    effective_assignee_id:
      row.effective_assignee_id != null
        ? Number(row.effective_assignee_id)
        : row.assignee_id != null
          ? Number(row.assignee_id)
          : null,
    effective_due_date:
      toIso(row.effective_due_date ?? row.due_date) || null,
    sort_order: Number(row.sort_order ?? 0),
    source_type: row.source_type == null ? null : String(row.source_type),
    source_key: row.source_key == null ? null : String(row.source_key),
    source_href: row.source_href == null ? null : String(row.source_href),
    completed_at: row.completed_at ? toIso(row.completed_at) || null : null,
    review_messages: reviewMessages,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    parent_title: row.parent_title == null ? null : String(row.parent_title),
    category: categoryName
      ? {
          id: Number(row.category_id),
          company_id: Number(row.company_id),
          name: categoryName,
          normalized_name: String(row.category_normalized_name ?? categoryName.toUpperCase()),
          color: String(row.category_color ?? "#6b7280"),
          archived_at: row.category_archived_at ? toIso(row.category_archived_at) || null : null,
          created_at: toIso(row.category_created_at) || "",
          updated_at: toIso(row.category_updated_at) || "",
        }
      : null,
    assignee_name: row.assignee_name == null ? null : String(row.assignee_name),
    assignee_avatar_data_url:
      row.assignee_avatar_data_url == null ? null : String(row.assignee_avatar_data_url),
  };
}

const WORK_ITEM_SELECT = `
  SELECT
    wi.id, wi.company_id, wi.parent_id, wi.category_id, wi.project_id, wi.assignee_id,
    wi.created_by, wi.title, wi.description, wi.type, wi.status, wi.priority, wi.start_date,
    wi.due_date, wi.sort_order, wi.source_type, wi.source_key, wi.source_href,
    wi.completed_at, wi.review_messages, wi.created_at, wi.updated_at,
    COALESCE(wi.assignee_id, parent.assignee_id) AS effective_assignee_id,
    COALESCE(wi.due_date, parent.due_date) AS effective_due_date,
    wc.name AS category_name,
    wc.normalized_name AS category_normalized_name,
    wc.color AS category_color,
    wc.archived_at AS category_archived_at,
    wc.created_at AS category_created_at,
    wc.updated_at AS category_updated_at,
    u.display_name AS assignee_name,
    u.avatar_data_url AS assignee_avatar_data_url,
    parent.title AS parent_title
  FROM work_items wi
  LEFT JOIN work_categories wc ON wi.category_id = wc.id
  LEFT JOIN work_items parent ON wi.parent_id = parent.id
  LEFT JOIN users u ON COALESCE(wi.assignee_id, parent.assignee_id) = u.id
`;

async function fetchHydratedWorkItem(
  db: D1Database,
  itemId: number,
  companyId: number,
): Promise<WorkItem> {
  const row = await db
    .prepare(`${WORK_ITEM_SELECT} WHERE wi.id = ? AND wi.company_id = ?`)
    .bind(itemId, companyId)
    .first<Record<string, unknown>>();
  if (!row) throw new HttpError("Tarea no encontrada.", 404);
  return formatWorkItem(row);
}

async function rollupParentWorkItemStatus(
  db: D1Database,
  companyId: number,
  parentId: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE work_items
       SET status = CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status NOT IN ('done', 'archived')
         ) THEN 'done'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'blocked'
         ) THEN 'blocked'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'validation'
         ) THEN 'validation'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'in_progress'
         ) THEN 'in_progress'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'planned'
         ) THEN 'planned'
         ELSE 'inbox'
       END,
       completed_at = CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status NOT IN ('done', 'archived')
         ) THEN COALESCE(completed_at, CURRENT_TIMESTAMP)
         ELSE NULL
       END,
       updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ?`,
    )
    .bind(parentId, companyId)
    .run();
}

async function listWorkProjectsPage(
  env: Env,
  companyId: number,
  statusFilter: string | undefined,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<WorkProject>> {
  const decoded = decodeCursor<{ created_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["(company_id = ? OR task_company_id = ?)"];
  const params: unknown[] = [companyId, companyId];
  const trimmedStatus = statusFilter?.trim();
  if (trimmedStatus && trimmedStatus !== "all") {
    clauses.push("status = ?");
    params.push(trimmedStatus);
  }
  if (decoded && typeof decoded.created_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(created_at < ? OR (created_at = ? AND id < ?))");
    params.push(decoded.created_at, decoded.created_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT ${WORK_PROJECT_COLUMNS} FROM work_projects
     WHERE ${clauses.join(" AND ")}
     ORDER BY created_at DESC, id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = await attachProjectRevenueMilestones(env.DB, slice.map(formatWorkProject));
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ created_at: String(last.created_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function getWorkProject(
  env: Env,
  companyId: number,
  reference: number | string,
): Promise<WorkProject> {
  const ref = String(reference ?? "").trim();
  const numericId = /^\d+$/.test(ref) ? Number(ref) : null;
  const row = await env.DB.prepare(
    `SELECT * FROM work_projects
     WHERE (company_id = ? OR task_company_id = ?)
       AND (uid = ? OR (? IS NOT NULL AND id = ?))
     LIMIT 1`,
  )
    .bind(companyId, companyId, ref, numericId, numericId)
    .first<Record<string, unknown>>();
  if (!row) throw new HttpError("Proyecto no encontrado.", 404);
  const [withMilestones] = await attachProjectRevenueMilestones(env.DB, [formatWorkProject(row)]);
  return withMilestones!;
}

async function upsertWorkProject(
  env: Env,
  user: { id: number; role: string; is_master?: boolean },
  companyId: number,
  input: WorkProjectInput,
): Promise<WorkProject> {
  const name = String(input.name ?? "").trim();
  if (!name) throw new HttpError("El nombre del proyecto es obligatorio.", 400);
  if (input.documents) {
    const docErr = validateProjectDocuments(input.documents);
    if (docErr) throw new HttpError(docErr, 400);
  }
  const logoErr = validateProjectLogo(input.logo_data_url);
  if (logoErr) throw new HttpError(logoErr, 400);

  let existing: Record<string, unknown> | null = null;
  if (input.id != null) {
    existing = await env.DB.prepare(
      "SELECT * FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
    )
      .bind(Number(input.id), companyId, companyId)
      .first<Record<string, unknown>>();
    if (!existing) throw new HttpError("Proyecto no encontrado.", 404);
  }

  const startDate =
    input.start_date !== undefined
      ? input.start_date ?? null
      : existing?.start_date
        ? toIso(existing.start_date)
        : null;
  const targetDate =
    input.target_date !== undefined
      ? input.target_date ?? null
      : existing?.target_date
        ? toIso(existing.target_date)
        : null;
  if (startDate && targetDate) {
    if (new Date(targetDate).getTime() < new Date(startDate).getTime()) {
      throw new HttpError("La fecha de fin no puede ser anterior a la fecha de inicio.", 400);
    }
  }

  const status = String(input.status ?? existing?.status ?? "planned");
  if (!["planned", "active", "paused", "done", "archived"].includes(status)) {
    throw new HttpError("Estado de proyecto no válido.", 400);
  }

  const projectType = String(
    input.project_type ??
      existing?.project_type ??
      (existing?.customer_id == null ? "own" : "client"),
  );
  if (!["own", "client", "internal"].includes(projectType)) {
    throw new HttpError("Tipo de proyecto no válido.", 400);
  }

  const requestedClientCompanyId =
    input.client_company_id !== undefined
      ? input.client_company_id == null
        ? null
        : Number(input.client_company_id)
      : existing?.client_company_id == null
        ? null
        : Number(existing.client_company_id);

  const clientCompanyId = projectType === "own" ? null : requestedClientCompanyId;
  if (projectType === "internal" && clientCompanyId == null && input.project_type !== undefined) {
    throw new HttpError("Selecciona la empresa propietaria.", 400);
  }
  if (clientCompanyId != null) {
    const comp = await env.DB.prepare("SELECT id FROM companies WHERE id = ? AND active = 1")
      .bind(clientCompanyId)
      .first<{ id: number }>();
    if (!comp) throw new HttpError("Empresa cliente no encontrada.", 404);
    if (!(await canUserAccessCompany(env, user, clientCompanyId))) {
      throw new HttpError("No tienes acceso a la empresa cliente.", 403);
    }
  }

  const taskCompanyId = projectType === "internal" ? clientCompanyId : companyId;
  if (projectType === "internal" && taskCompanyId == null) {
    throw new HttpError("Selecciona la empresa propietaria.", 400);
  }
  if (taskCompanyId != null) {
    const taskComp = await env.DB.prepare("SELECT id FROM companies WHERE id = ? AND active = 1")
      .bind(taskCompanyId)
      .first<{ id: number }>();
    if (!taskComp) throw new HttpError("Empresa de tareas no encontrada.", 404);
    if (!(await canUserAccessCompany(env, user, taskCompanyId))) {
      throw new HttpError("No tienes acceso a la empresa de tareas.", 403);
    }
  }

  const valueCents = Number(input.value_cents ?? existing?.value_cents ?? 0);
  if (!Number.isFinite(valueCents) || valueCents < 0) {
    throw new HttpError("El valor del proyecto no puede ser negativo.", 400);
  }
  const monthlyEstimateCents =
    input.revenue_milestones !== undefined
      ? input.revenue_milestones.reduce((sum, m) => sum + Number(m.amount_cents || 0), 0)
      : Number(input.monthly_estimate_cents ?? existing?.monthly_estimate_cents ?? 0);
  if (!Number.isFinite(monthlyEstimateCents) || monthlyEstimateCents < 0) {
    throw new HttpError("La estimación mensual no puede ser negativa.", 400);
  }

  const revenueTargetDate =
    input.revenue_target_date !== undefined
      ? input.revenue_target_date ?? null
      : existing?.revenue_target_date
        ? toIso(existing.revenue_target_date)
        : null;
  const description =
    input.description !== undefined ? String(input.description ?? "") : String(existing?.description ?? "");
  const documents =
    input.documents !== undefined
      ? normalizeProjectDocuments(input.documents)
      : parseJsonArray(existing?.documents, []);
  const requests =
    input.requests !== undefined ? input.requests : parseJsonArray(existing?.requests, []);
  const prd =
    input.prd !== undefined ? normalizeProjectPrd(input.prd) : normalizeProjectPrd(existing?.prd);
  const existingStack = parseJsonArray<string>(existing?.tech_stack, []);
  const techStack =
    input.tech_stack !== undefined
      ? normalizeTechStack(input.tech_stack)
      : normalizeTechStack(existingStack);
  const brief =
    input.brief !== undefined
      ? normalizeProjectBrief(input.brief, techStack)
      : normalizeProjectBrief(parseJsonObject(existing?.brief, {}), techStack);
  const management =
    input.management !== undefined
      ? normalizeProjectManagement(input.management)
      : normalizeProjectManagement(parseJsonObject(existing?.management, {}));

  const ownerCompanyId = existing ? Number(existing.company_id) : companyId;
  const logoDataUrl =
    input.logo_data_url !== undefined
      ? String(input.logo_data_url ?? "")
      : String(existing?.logo_data_url ?? "");
  let effectiveLogoDataUrl = logoDataUrl;
  if (!effectiveLogoDataUrl && projectType === "own") {
    const ownerRow = await env.DB.prepare("SELECT logo_data_url FROM companies WHERE id = ?")
      .bind(ownerCompanyId)
      .first<{ logo_data_url?: string }>();
    effectiveLogoDataUrl = String(ownerRow?.logo_data_url ?? "");
  }

  const requestedCustomerId =
    input.customer_id !== undefined
      ? input.customer_id == null
        ? null
        : Number(input.customer_id)
      : existing?.customer_id == null
        ? null
        : Number(existing.customer_id);
  const customerId = projectType === "client" ? requestedCustomerId : null;
  if (customerId != null) {
    const cust = await env.DB.prepare("SELECT id FROM customers WHERE id = ? AND company_id = ?")
      .bind(customerId, ownerCompanyId)
      .first<{ id: number }>();
    if (!cust) throw new HttpError("Cliente no encontrado en la empresa activa.", 404);
  }

  if (input.revenue_milestones !== undefined) {
    const minimumMonth = new Date().toISOString().slice(0, 7);
    const milestoneMonths = new Set<string>();
    for (const milestone of input.revenue_milestones) {
      if (
        Number(milestone.amount_cents) <= 0 ||
        !/^\d{4}-\d{2}$/.test(String(milestone.target_month ?? "")) ||
        String(milestone.target_month) < minimumMonth ||
        milestoneMonths.has(String(milestone.target_month))
      ) {
        throw new HttpError(
          "Cada hito mensual debe tener un importe y un mes futuro no repetido.",
          400,
        );
      }
      milestoneMonths.add(String(milestone.target_month));
    }
  }

  let projectId: number;
  if (existing) {
    projectId = Number(existing.id);
    await env.DB.prepare(
      `UPDATE work_projects SET
         name = ?,
         project_type = ?,
         client_company_id = ?,
         task_company_id = ?,
         description = ?,
         status = ?,
         customer_id = ?,
         value_cents = ?,
         monthly_estimate_cents = ?,
         revenue_target_date = ?,
         documents = ?,
         requests = ?,
         prd = ?,
         tech_stack = ?,
         brief = ?,
         management = ?,
         logo_data_url = ?,
         start_date = ?,
         target_date = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ?`,
    )
      .bind(
        name,
        projectType,
        clientCompanyId,
        taskCompanyId ?? ownerCompanyId,
        description,
        status,
        customerId,
        Math.round(valueCents),
        Math.round(monthlyEstimateCents),
        revenueTargetDate,
        JSON.stringify(documents),
        JSON.stringify(requests),
        prd,
        JSON.stringify(techStack),
        JSON.stringify(brief),
        JSON.stringify(management),
        effectiveLogoDataUrl,
        startDate,
        targetDate,
        projectId,
        ownerCompanyId,
      )
      .run();
  } else {
    const uid = crypto.randomUUID();
    const inserted = await env.DB.prepare(
      `INSERT INTO work_projects (
         uid, company_id, project_type, client_company_id, task_company_id, customer_id,
         value_cents, monthly_estimate_cents, revenue_target_date, documents, requests,
         prd, tech_stack, brief, management, logo_data_url,
         name, description, status, start_date, target_date, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        uid,
        companyId,
        projectType,
        clientCompanyId,
        taskCompanyId ?? companyId,
        customerId,
        Math.round(valueCents),
        Math.round(monthlyEstimateCents),
        revenueTargetDate,
        JSON.stringify(documents),
        JSON.stringify(requests),
        prd,
        JSON.stringify(techStack),
        JSON.stringify(brief),
        JSON.stringify(management),
        effectiveLogoDataUrl,
        name,
        description,
        status,
        startDate,
        targetDate,
        user.id,
      )
      .run();
    projectId = Number(inserted.meta.last_row_id);
  }

  if (input.revenue_milestones !== undefined) {
    const stmts = [
      env.DB.prepare(
        "DELETE FROM work_project_revenue_milestones WHERE project_id = ? AND company_id = ?",
      ).bind(projectId, ownerCompanyId),
      ...input.revenue_milestones.map((milestone) =>
        env.DB.prepare(
          `INSERT INTO work_project_revenue_milestones (company_id, project_id, amount_cents, target_month)
           VALUES (?, ?, ?, ?)`,
        ).bind(ownerCompanyId, projectId, Math.round(Number(milestone.amount_cents)), milestone.target_month),
      ),
    ];
    await env.DB.batch(stmts);
  }

  const fetched = await env.DB.prepare(
    "SELECT * FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
  )
    .bind(projectId, companyId, companyId)
    .first<Record<string, unknown>>();
  const [withMilestones] = await attachProjectRevenueMilestones(env.DB, [formatWorkProject(fetched!)]);
  return withMilestones!;
}

async function archiveWorkProject(
  env: Env,
  companyId: number,
  id: number,
): Promise<WorkProject> {
  const res = await env.DB.prepare(
    `UPDATE work_projects
     SET status = 'archived', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND (company_id = ? OR task_company_id = ?)`,
  )
    .bind(id, companyId, companyId)
    .run();
  if (!res.meta.changes) throw new HttpError("Proyecto no encontrado.", 404);
  const fetched = await env.DB.prepare(
    "SELECT * FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
  )
    .bind(id, companyId, companyId)
    .first<Record<string, unknown>>();
  return formatWorkProject(fetched!);
}

async function deleteProjectWorkItems(
  env: Env,
  companyId: number,
  projectId: number,
  itemIds?: number[],
): Promise<number> {
  const project = await env.DB.prepare(
    "SELECT id, company_id, task_company_id FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
  )
    .bind(projectId, companyId, companyId)
    .first<{ id: number; company_id: number; task_company_id: number | null }>();
  if (!project) throw new HttpError("Proyecto no encontrado.", 404);

  const taskCompanyId = Number(project.task_company_id ?? project.company_id);

  if (Array.isArray(itemIds) && itemIds.length > 0) {
    const cleanIds = Array.from(
      new Set(itemIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (cleanIds.length === 0) return 0;

    const toDeleteIds = new Set<number>();
    for (const chunk of chunkArray(cleanIds, 25)) {
      const placeholders = chunk.map(() => "?").join(", ");
      let afterId = 0;
      while (true) {
        const matched = await env.DB.prepare(
          `SELECT id FROM work_items
           WHERE project_id = ? AND company_id = ?
             AND (id IN (${placeholders}) OR parent_id IN (${placeholders}))
             AND id > ?
           ORDER BY id ASC
           LIMIT ?`,
        )
          .bind(projectId, taskCompanyId, ...chunk, ...chunk, afterId, MAX_PAGE_LIMIT)
          .all<{ id: number }>();
        for (const row of matched.results) {
          toDeleteIds.add(Number(row.id));
        }
        if (matched.results.length < MAX_PAGE_LIMIT) break;
        const nextId = Number(matched.results[matched.results.length - 1]?.id ?? 0);
        if (nextId <= afterId) break;
        afterId = nextId;
      }
    }

    if (toDeleteIds.size === 0) return 0;
    for (const chunk of chunkArray(Array.from(toDeleteIds), 50)) {
      const placeholders = chunk.map(() => "?").join(", ");
      await env.DB.prepare(
        `DELETE FROM work_items
         WHERE project_id = ? AND company_id = ? AND id IN (${placeholders})`,
      )
        .bind(projectId, taskCompanyId, ...chunk)
        .run();
    }
    return toDeleteIds.size;
  }

  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM work_items WHERE project_id = ? AND company_id = ?",
  )
    .bind(projectId, taskCompanyId)
    .first<{ count: number }>();
  const total = Number(countRow?.count ?? 0);
  if (total > 0) {
    await env.DB.prepare("DELETE FROM work_items WHERE project_id = ? AND company_id = ?")
      .bind(projectId, taskCompanyId)
      .run();
  }
  return total;
}

async function listWorkItemsPage(
  env: Env,
  companyId: number,
  filters: WorkItemFilters | undefined,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<WorkItem>> {
  const decoded = decodeCursor<{ sort_order?: unknown; created_at?: unknown; id?: unknown }>(cursor);
  let workCompanyId = companyId;
  if (typeof filters?.project_id === "number") {
    const proj = await env.DB.prepare(
      `SELECT COALESCE(task_company_id, company_id) AS task_company_id
       FROM work_projects
       WHERE id = ? AND (company_id = ? OR task_company_id = ?)
       LIMIT 1`,
    )
      .bind(filters.project_id, companyId, companyId)
      .first<{ task_company_id: number }>();
    if (!proj) throw new HttpError("Proyecto no encontrado.", 404);
    workCompanyId = Number(proj.task_company_id);
  }

  const clauses = ["wi.company_id = ?"];
  const params: unknown[] = [workCompanyId];

  if (filters) {
    if (filters.status) {
      clauses.push("wi.status = ?");
      params.push(filters.status);
    }
    if (filters.type) {
      clauses.push("wi.type = ?");
      params.push(filters.type);
    }
    if (filters.priority) {
      clauses.push("wi.priority = ?");
      params.push(filters.priority);
    }
    if (filters.category_id !== undefined) {
      if (filters.category_id === null) {
        clauses.push("wi.category_id IS NULL");
      } else {
        clauses.push("wi.category_id = ?");
        params.push(Number(filters.category_id));
      }
    }
    if (filters.project_id !== undefined) {
      if (filters.project_id === null) {
        clauses.push("wi.project_id IS NULL");
      } else if (typeof filters.project_id === "number") {
        clauses.push("wi.project_id = ?");
        params.push(filters.project_id);
      }
    }
    if (filters.assignee_id !== undefined) {
      if (filters.assignee_id === null) {
        clauses.push("COALESCE(wi.assignee_id, parent.assignee_id) IS NULL");
      } else {
        clauses.push("COALESCE(wi.assignee_id, parent.assignee_id) = ?");
        params.push(Number(filters.assignee_id));
      }
    }
    if (filters.text && filters.text.trim()) {
      const pattern = `%${filters.text.trim()}%`;
      clauses.push("(LOWER(wi.title) LIKE LOWER(?) OR LOWER(wi.description) LIKE LOWER(?))");
      params.push(pattern, pattern);
    }
  }

  if (
    decoded &&
    Number.isFinite(Number(decoded.sort_order)) &&
    typeof decoded.created_at === "string" &&
    Number.isInteger(Number(decoded.id))
  ) {
    const sortOrder = Number(decoded.sort_order);
    clauses.push(
      "(wi.sort_order > ? OR (wi.sort_order = ? AND (wi.created_at < ? OR (wi.created_at = ? AND wi.id < ?))))",
    );
    params.push(sortOrder, sortOrder, decoded.created_at, decoded.created_at, Number(decoded.id));
  }

  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `${WORK_ITEM_SELECT}
     WHERE ${clauses.join(" AND ")}
     ORDER BY wi.sort_order ASC, wi.created_at DESC, wi.id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({
          sort_order: Number(last.sort_order ?? 0),
          created_at: String(last.created_at ?? ""),
          id: Number(last.id),
        })
      : null;
  return {
    items: slice.map(formatWorkItem),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function listWorkMembersPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<WorkMember>> {
  const decoded = decodeCursor<{ id?: unknown }>(cursor);
  const clauses = ["cm.company_id = ?", "u.active = 1"];
  const params: unknown[] = [companyId];
  if (decoded && Number.isInteger(Number(decoded.id))) {
    clauses.push("u.id > ?");
    params.push(Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT u.id, u.display_name, cm.role
     FROM company_members cm
     JOIN users u ON cm.user_id = u.id
     WHERE ${clauses.join(" AND ")}
     ORDER BY u.id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<{ id: number; display_name: string; role: UserRole }>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor = hasMore && last ? encodeCursor({ id: Number(last.id) }) : null;
  return {
    items: slice.map((r) => ({
      id: Number(r.id),
      display_name: String(r.display_name),
      role: r.role,
    })),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function upsertWorkItem(
  env: Env,
  user: { id: number },
  companyId: number,
  input: WorkItemInput,
): Promise<WorkItem> {
  const title = String(input.title ?? "").trim();
  if (!title) throw new HttpError("El título es obligatorio.", 400);
  const truncatedTitle = title.slice(0, 255);

  if (input.assignee_id != null) {
    const member = await env.DB.prepare(
      `SELECT u.id
       FROM company_members cm
       JOIN users u ON cm.user_id = u.id
       WHERE cm.company_id = ? AND u.id = ? AND u.active = 1
       LIMIT 1`,
    )
      .bind(companyId, Number(input.assignee_id))
      .first<{ id: number }>();
    if (!member) {
      throw new HttpError("El responsable no pertenece a esta empresa.", 400);
    }
  }

  let categoryId: number | null = input.category_id ?? null;
  if (input.category_name && input.category_name.trim() !== "") {
    const catName = input.category_name.trim();
    const normName = catName.toUpperCase();
    const existingCat = await env.DB.prepare(
      "SELECT id FROM work_categories WHERE company_id = ? AND normalized_name = ? LIMIT 1",
    )
      .bind(companyId, normName)
      .first<{ id: number }>();
    if (existingCat) {
      categoryId = Number(existingCat.id);
    } else {
      const createdCat = await env.DB.prepare(
        "INSERT INTO work_categories (company_id, name, normalized_name, color) VALUES (?, ?, ?, '#6b7280')",
      )
        .bind(companyId, catName, normName)
        .run();
      categoryId = Number(createdCat.meta.last_row_id);
    }
  }

  if (categoryId != null) {
    const catCheck = await env.DB.prepare(
      "SELECT id FROM work_categories WHERE id = ? AND company_id = ?",
    )
      .bind(Number(categoryId), companyId)
      .first<{ id: number }>();
    if (!catCheck) throw new HttpError("La categoría no pertenece a esta empresa.", 400);
  }

  if (input.project_id != null) {
    const proj = await env.DB.prepare(
      "SELECT id, status FROM work_projects WHERE id = ? AND (company_id = ? OR task_company_id = ?)",
    )
      .bind(Number(input.project_id), companyId, companyId)
      .first<{ id: number; status: string }>();
    if (!proj) throw new HttpError("El proyecto no pertenece a esta empresa.", 400);
    if (proj.status === "archived") {
      throw new HttpError("No se pueden crear ni asignar tareas a un proyecto archivado.", 409);
    }
  }

  let existing: Record<string, unknown> | null = null;
  if (input.id != null) {
    existing = await env.DB.prepare("SELECT * FROM work_items WHERE id = ? AND company_id = ?")
      .bind(Number(input.id), companyId)
      .first<Record<string, unknown>>();
    if (!existing) throw new HttpError("Tarea no encontrada.", 404);
  }

  let parentId: number | null =
    input.parent_id !== undefined
      ? input.parent_id == null
        ? null
        : Number(input.parent_id)
      : existing?.parent_id == null
        ? null
        : Number(existing.parent_id);
  const previousParentId = existing?.parent_id == null ? null : Number(existing.parent_id);
  let effectiveProjectId =
    input.project_id !== undefined
      ? input.project_id == null
        ? null
        : Number(input.project_id)
      : existing?.project_id == null
        ? null
        : Number(existing.project_id);

  if (parentId != null) {
    const parent = await env.DB.prepare(
      "SELECT id, parent_id, project_id, status FROM work_items WHERE id = ? AND company_id = ?",
    )
      .bind(parentId, companyId)
      .first<{ id: number; parent_id: number | null; project_id: number | null; status: string }>();
    if (!parent) throw new HttpError("La tarea padre no pertenece a esta empresa.", 400);
    if (Number(parent.id) === Number(input.id ?? 0)) {
      throw new HttpError("Una tarea no puede ser su propia subtarea.", 400);
    }
    if (parent.parent_id != null) {
      throw new HttpError("Las subtareas no pueden tener otras subtareas.", 400);
    }
    if (parent.status === "archived") {
      throw new HttpError("No se pueden añadir subtareas a una tarea archivada.", 409);
    }
    if (input.id != null) {
      const child = await env.DB.prepare(
        "SELECT id FROM work_items WHERE parent_id = ? AND company_id = ? AND status <> 'archived' LIMIT 1",
      )
        .bind(Number(input.id), companyId)
        .first<{ id: number }>();
      if (child) {
        throw new HttpError("Una tarea con subtareas no puede convertirse en subtarea.", 400);
      }
    }
    parentId = Number(parent.id);
    effectiveProjectId = parent.project_id == null ? null : Number(parent.project_id);
  }

  const targetStatus = String(input.status ?? existing?.status ?? "inbox");
  if (
    targetStatus === "done" &&
    existing?.status !== "validation" &&
    existing?.status !== "done"
  ) {
    throw new HttpError("La tarea debe pasar por Validación antes de marcarla como hecha.", 400);
  }

  const sourceType =
    input.source_type !== undefined
      ? input.source_type ?? null
      : existing?.source_type == null
        ? null
        : String(existing.source_type);
  const sourceKey =
    input.source_key !== undefined
      ? input.source_key ?? null
      : existing?.source_key == null
        ? null
        : String(existing.source_key);
  const isActive = targetStatus !== "done" && targetStatus !== "archived";

  if (sourceType && sourceKey && isActive) {
    const dup =
      input.id != null
        ? await env.DB.prepare(
            `SELECT id FROM work_items
             WHERE company_id = ? AND source_type = ? AND source_key = ?
               AND status NOT IN ('done', 'archived') AND id <> ?
             LIMIT 1`,
          )
            .bind(companyId, sourceType, sourceKey, Number(input.id))
            .first<{ id: number }>()
        : await env.DB.prepare(
            `SELECT id FROM work_items
             WHERE company_id = ? AND source_type = ? AND source_key = ?
               AND status NOT IN ('done', 'archived')
             LIMIT 1`,
          )
            .bind(companyId, sourceType, sourceKey)
            .first<{ id: number }>();
    if (dup) {
      throw new HttpError("Ya existe una tarea activa para este origen.", 409);
    }
  }

  const completedAt =
    targetStatus === "done"
      ? existing && existing.status === "done" && existing.completed_at
        ? toIso(existing.completed_at)
        : new Date().toISOString()
      : null;
  const reviewMessages =
    input.review_messages !== undefined
      ? input.review_messages
      : parseJsonArray<WorkReviewMessage>(existing?.review_messages, []);

  let itemId: number;
  if (existing) {
    itemId = Number(existing.id);
    await env.DB.prepare(
      `UPDATE work_items SET
         parent_id = ?,
         category_id = ?,
         project_id = ?,
         assignee_id = ?,
         title = ?,
         description = ?,
         type = ?,
         status = ?,
         priority = ?,
         start_date = ?,
         due_date = ?,
         sort_order = ?,
         source_type = ?,
         source_key = ?,
         source_href = ?,
         completed_at = ?,
         review_messages = ?,
         updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ?`,
    )
      .bind(
        parentId,
        categoryId,
        effectiveProjectId,
        input.assignee_id !== undefined ? input.assignee_id : existing.assignee_id ?? null,
        truncatedTitle,
        input.description !== undefined ? input.description : String(existing.description ?? ""),
        String(input.type ?? existing.type ?? "task"),
        targetStatus,
        String(input.priority ?? existing.priority ?? "normal"),
        input.start_date !== undefined ? input.start_date ?? null : existing.start_date ?? null,
        input.due_date !== undefined ? input.due_date ?? null : existing.due_date ?? null,
        Number(input.sort_order ?? existing.sort_order ?? 0),
        sourceType,
        sourceKey,
        input.source_href !== undefined ? input.source_href ?? null : existing.source_href ?? null,
        completedAt,
        JSON.stringify(reviewMessages),
        itemId,
        companyId,
      )
      .run();
  } else {
    const inserted = await env.DB.prepare(
      `INSERT INTO work_items (
         company_id, parent_id, category_id, project_id, assignee_id, created_by,
         title, description, type, status, priority, start_date, due_date,
         sort_order, source_type, source_key, source_href, completed_at, review_messages
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        companyId,
        parentId,
        categoryId,
        effectiveProjectId,
        input.assignee_id ?? null,
        user.id,
        truncatedTitle,
        input.description ?? "",
        String(input.type ?? "task"),
        targetStatus,
        String(input.priority ?? "normal"),
        input.start_date ?? null,
        input.due_date ?? null,
        Number(input.sort_order ?? 0),
        sourceType,
        sourceKey,
        input.source_href ?? null,
        completedAt,
        JSON.stringify(reviewMessages),
      )
      .run();
    itemId = Number(inserted.meta.last_row_id);
  }

  const affectedParents = Array.from(
    new Set([previousParentId, parentId].filter((id): id is number => id != null)),
  );
  for (const affectedParentId of affectedParents) {
    await rollupParentWorkItemStatus(env.DB, companyId, affectedParentId);
  }

  return fetchHydratedWorkItem(env.DB, itemId, companyId);
}

async function submitTaskForClientValidation(
  env: Env,
  user: { id: number; display_name: string; role: string },
  companyId: number,
  taskId: number,
) {
  requireAdmin(user);
  const row = await env.DB.prepare(
    `SELECT wi.*, p.uid AS project_uid, p.name AS project_name, p.project_type, p.customer_id,
            c.phone AS customer_phone
     FROM work_items wi
     INNER JOIN work_projects p ON p.id = wi.project_id
     LEFT JOIN customers c ON c.id = p.customer_id
     WHERE wi.id = ? AND wi.company_id = ?
       AND (p.company_id = ? OR p.task_company_id = ?)
     LIMIT 1`,
  )
    .bind(taskId, companyId, companyId, companyId)
    .first<Record<string, unknown>>();
  if (!row) throw new HttpError("Tarea no encontrada.", 404);
  if (row.project_type !== "client" && row.customer_id == null) {
    throw new HttpError(
      "La columna Validar cliente solo está disponible en proyectos de cliente.",
      400,
    );
  }
  if (row.status !== "validation") {
    throw new HttpError("La tarea debe pasar primero por Validación interna.", 400);
  }

  const reviews = parseJsonArray<WorkReviewMessage>(row.review_messages, []);
  const latestDecision = [...reviews]
    .reverse()
    .find((entry) =>
      ["internal_approved", "client_approved", "changes_requested"].includes(String(entry?.kind)),
    );
  if (latestDecision?.kind === "internal_approved") {
    return {
      ...formatWorkItem(row),
      client_notification: {
        notified: 0,
        failed: 0,
        warning: "La tarea ya estaba pendiente del cliente",
      },
    };
  }

  const contacts = await env.DB.prepare(
    `SELECT u.phone
     FROM project_client_access access
     INNER JOIN users u ON u.id = access.user_id AND u.active = 1
     WHERE access.project_id = ? AND COALESCE(u.phone, '') <> ''
     LIMIT ?`,
  )
    .bind(Number(row.project_id), MAX_PAGE_LIMIT)
    .all<{ phone: string }>();

  const phones = Array.from(
    new Set(
      [
        ...contacts.results.map((c) => normalizeWhatsAppPhone(String(c.phone))),
        ...(row.customer_phone ? [normalizeWhatsAppPhone(String(row.customer_phone))] : []),
      ].filter((phone) => phone.length > 4),
    ),
  );
  if (!phones.length) {
    throw new HttpError(
      "El proyecto no tiene ningún contacto de cliente con teléfono para avisar por WhatsApp.",
      400,
    );
  }

  const linkRow = await env.DB.prepare(
    "SELECT device_id FROM company_whatsapp_links WHERE company_id = ? LIMIT 1",
  )
    .bind(companyId)
    .first<{ device_id?: string }>();
  const deviceId = String(linkRow?.device_id || gowaDeviceId(companyId, user.id));
  const waStatus = await gowaStatus(env, deviceId);
  if (!waStatus.connected && !waStatus.logged_in) {
    throw new HttpError(
      "Conecta el WhatsApp de la empresa antes de enviar la tarea al cliente.",
      400,
    );
  }

  const review: WorkReviewMessage = {
    id: randomHex(12),
    author_id: Number(user.id),
    author_name: user.display_name,
    message: "Validación interna superada. Pendiente de aprobación del cliente.",
    created_at: new Date().toISOString(),
    kind: "internal_approved",
  };
  const saved = await upsertWorkItem(env, user, companyId, {
    id: Number(row.id),
    title: String(row.title),
    status: "validation",
    review_messages: [...reviews, review],
  });

  const msg = `Tienes una tarea pendiente de validación en «${String(row.project_name)}»:\n\n${String(row.title)}\n\nEntra en tu portal de cliente para aprobarla o solicitar cambios.`;
  const deliveries = await Promise.allSettled(
    phones.map((phone) => gowaSendText(env, deviceId, phone, msg)),
  );
  const notified = deliveries.filter((d) => d.status === "fulfilled").length;
  const failed = deliveries.length - notified;

  await env.DB.prepare(
    `INSERT INTO plugin_audit_log (company_id, user_id, plugin_key, action, tool_name, result, summary)
     VALUES (?, ?, 'whatsapp_gowa', ?, 'send_text', ?, ?)`,
  )
    .bind(
      companyId,
      user.id,
      failed ? "client_validation_partial" : "client_validation_sent",
      failed ? "error" : "ok",
      `Validación de tarea ${taskId}: ${notified} enviados, ${failed} fallidos`,
    )
    .run();

  return {
    ...saved,
    client_notification: {
      notified,
      failed,
      ...(failed
        ? {
            warning: `${failed} aviso${failed === 1 ? "" : "s"} de WhatsApp no se ha${failed === 1 ? "" : "n"} podido enviar`,
          }
        : {}),
    },
  };
}

async function archiveWorkItem(env: Env, companyId: number, id: number): Promise<WorkItem> {
  const existing = await env.DB.prepare(
    "SELECT id, parent_id FROM work_items WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .first<{ id: number; parent_id: number | null }>();
  if (!existing) throw new HttpError("Tarea no encontrada.", 404);

  await env.DB.prepare(
    `UPDATE work_items
     SET status = 'archived', completed_at = NULL, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND company_id = ?`,
  )
    .bind(id, companyId)
    .run();

  if (existing.parent_id != null) {
    await rollupParentWorkItemStatus(env.DB, companyId, Number(existing.parent_id));
  }
  return fetchHydratedWorkItem(env.DB, id, companyId);
}

async function listWorkCategoriesPage(
  env: Env,
  companyId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<WorkCategory>> {
  const decoded = decodeCursor<{ name?: unknown; id?: unknown }>(cursor);
  const clauses = ["company_id = ?", "archived_at IS NULL"];
  const params: unknown[] = [companyId];
  if (decoded && typeof decoded.name === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(name > ? OR (name = ? AND id > ?))");
    params.push(decoded.name, decoded.name, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT id, company_id, name, normalized_name, color, archived_at, created_at, updated_at
     FROM work_categories
     WHERE ${clauses.join(" AND ")}
     ORDER BY name ASC, id ASC
     LIMIT ?`,
  )
    .bind(...params)
    .all<Record<string, unknown>>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor({ name: String(last.name ?? ""), id: Number(last.id) }) : null;
  return {
    items: slice.map(formatWorkCategory),
    next_cursor: nextCursor,
    has_more: hasMore,
  };
}

async function upsertWorkCategory(
  env: Env,
  companyId: number,
  input: { id?: number | null; name?: string; color?: string },
): Promise<WorkCategory> {
  const trimmed = String(input?.name ?? "").trim();
  if (!trimmed) throw new HttpError("El nombre de la categoría es obligatorio.", 400);
  const normName = trimmed.toUpperCase();

  if (input?.id) {
    const id = Number(input.id);
    const dup = await env.DB.prepare(
      "SELECT id FROM work_categories WHERE company_id = ? AND normalized_name = ? AND id <> ?",
    )
      .bind(companyId, normName, id)
      .first<{ id: number }>();
    if (dup) throw new HttpError("Ya existe una categoría con ese nombre.", 409);

    const updated = await env.DB.prepare(
      `UPDATE work_categories
       SET name = ?, normalized_name = ?, color = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND company_id = ?`,
    )
      .bind(trimmed, normName, input.color || "#3b82f6", id, companyId)
      .run();
    if (!updated.meta.changes) throw new HttpError("Categoría no encontrada.", 404);

    const row = await env.DB.prepare(
      "SELECT * FROM work_categories WHERE id = ? AND company_id = ?",
    )
      .bind(id, companyId)
      .first<Record<string, unknown>>();
    return formatWorkCategory(row!);
  }

  const dup = await env.DB.prepare(
    "SELECT id FROM work_categories WHERE company_id = ? AND normalized_name = ? AND archived_at IS NULL",
  )
    .bind(companyId, normName)
    .first<{ id: number }>();
  if (dup) throw new HttpError("Ya existe una categoría con ese nombre.", 409);

  const inserted = await env.DB.prepare(
    "INSERT INTO work_categories (company_id, name, normalized_name, color) VALUES (?, ?, ?, ?)",
  )
    .bind(companyId, trimmed, normName, input?.color || "#3b82f6")
    .run();
  const row = await env.DB.prepare("SELECT * FROM work_categories WHERE id = ? AND company_id = ?")
    .bind(Number(inserted.meta.last_row_id), companyId)
    .first<Record<string, unknown>>();
  return formatWorkCategory(row!);
}

async function renameWorkCategory(
  env: Env,
  companyId: number,
  id: number,
  name: string,
): Promise<WorkCategory> {
  const trimmed = String(name ?? "").trim();
  if (!trimmed) throw new HttpError("El nombre de la categoría es obligatorio.", 400);
  const normName = trimmed.toUpperCase();

  const dup = await env.DB.prepare(
    "SELECT id FROM work_categories WHERE company_id = ? AND normalized_name = ? AND id <> ?",
  )
    .bind(companyId, normName, id)
    .first<{ id: number }>();
  if (dup) throw new HttpError("Ya existe una categoría con ese nombre.", 409);

  const res = await env.DB.prepare(
    `UPDATE work_categories
     SET name = ?, normalized_name = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND company_id = ?`,
  )
    .bind(trimmed, normName, id, companyId)
    .run();
  if (!res.meta.changes) throw new HttpError("Categoría no encontrada.", 404);

  const row = await env.DB.prepare(
    "SELECT * FROM work_categories WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  return formatWorkCategory(row!);
}

async function mergeWorkCategories(
  env: Env,
  companyId: number,
  sourceId: number,
  targetId: number,
): Promise<WorkCategory> {
  if (sourceId === targetId) {
    throw new HttpError("La categoría de origen y destino no pueden ser la misma.", 400);
  }
  const check = await env.DB.prepare(
    "SELECT id FROM work_categories WHERE id IN (?, ?) AND company_id = ? LIMIT 2",
  )
    .bind(sourceId, targetId, companyId)
    .all<{ id: number }>();
  if (check.results.length < 2) throw new HttpError("Categoría no encontrada.", 404);

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE work_items SET category_id = ?, updated_at = CURRENT_TIMESTAMP WHERE company_id = ? AND category_id = ?",
    ).bind(targetId, companyId, sourceId),
    env.DB.prepare(
      "UPDATE work_categories SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?",
    ).bind(sourceId, companyId),
  ]);

  const target = await env.DB.prepare(
    "SELECT * FROM work_categories WHERE id = ? AND company_id = ?",
  )
    .bind(targetId, companyId)
    .first<Record<string, unknown>>();
  return formatWorkCategory(target!);
}

async function archiveWorkCategory(
  env: Env,
  companyId: number,
  id: number,
): Promise<WorkCategory> {
  const res = await env.DB.prepare(
    "UPDATE work_categories SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .run();
  if (!res.meta.changes) throw new HttpError("Categoría no encontrada.", 404);
  const row = await env.DB.prepare(
    "SELECT * FROM work_categories WHERE id = ? AND company_id = ?",
  )
    .bind(id, companyId)
    .first<Record<string, unknown>>();
  return formatWorkCategory(row!);
}

async function captureDashboardAlert(
  env: Env,
  user: { id: number },
  companyId: number,
  input: Record<string, unknown>,
): Promise<WorkItem> {
  const alertId = String(input?.alertId || input?.alert_id || input?.id || "").trim();
  if (!alertId) throw new HttpError("ID de alerta obligatorio.", 400);

  const existing = await env.DB.prepare(
    `SELECT id FROM work_items
     WHERE company_id = ? AND source_type = 'dashboard_alert' AND source_key = ?
       AND status NOT IN ('done', 'archived')
     LIMIT 1`,
  )
    .bind(companyId, alertId)
    .first<{ id: number }>();
  if (existing) {
    return fetchHydratedWorkItem(env.DB, Number(existing.id), companyId);
  }

  let catName = "General";
  if (alertId === "stock") catName = "Inventario";
  else if (alertId === "backup") catName = "Administración";
  else if (alertId === "no-sales" || alertId === "sales-down") catName = "Ventas";

  const title = String(input?.title || `Alerta: ${alertId}`);
  const description = String(input?.detail || input?.description || "");
  const sourceHref = (input?.href || input?.source_href || null) as string | null;

  return upsertWorkItem(env, user, companyId, {
    title,
    description,
    type: "task",
    status: "inbox",
    priority: "high",
    category_name: catName,
    source_type: "dashboard_alert",
    source_key: alertId,
    source_href: sourceHref,
  });
}

async function portalGetProject(
  env: Env,
  userId: number,
  reference: string,
): Promise<ClientPortalProject> {
  const ref = String(reference ?? "");
  const row = await env.DB.prepare(
    `SELECT p.* FROM work_projects p
     INNER JOIN project_client_access access ON access.project_id = p.id
     WHERE access.user_id = ? AND (p.uid = ? OR CAST(p.id AS TEXT) = ?)
     LIMIT 1`,
  )
    .bind(userId, ref, ref)
    .first<Record<string, unknown>>();
  if (!row) throw new HttpError("Proyecto no encontrado o sin acceso.", 404);

  const projectId = Number(row.id);
  const loadPortalTasks = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = [];
    let afterSort = Number.NEGATIVE_INFINITY;
    let afterCreated = "";
    let afterId = 0;
    let first = true;
    while (true) {
      const page = first
        ? await env.DB.prepare(
            `SELECT wi.id, wi.parent_id, wi.title, wi.status, wi.priority, wi.due_date, wi.review_messages,
                    wi.sort_order, wi.created_at,
                    COALESCE(wi.due_date, parent.due_date) AS effective_due_date
             FROM work_items wi
             LEFT JOIN work_items parent ON parent.id = wi.parent_id
             WHERE wi.project_id = ? AND wi.status <> 'archived'
             ORDER BY wi.sort_order ASC, wi.created_at ASC, wi.id ASC
             LIMIT ?`,
          )
            .bind(projectId, MAX_PAGE_LIMIT)
            .all<Record<string, unknown>>()
        : await env.DB.prepare(
            `SELECT wi.id, wi.parent_id, wi.title, wi.status, wi.priority, wi.due_date, wi.review_messages,
                    wi.sort_order, wi.created_at,
                    COALESCE(wi.due_date, parent.due_date) AS effective_due_date
             FROM work_items wi
             LEFT JOIN work_items parent ON parent.id = wi.parent_id
             WHERE wi.project_id = ? AND wi.status <> 'archived'
               AND (wi.sort_order > ? OR (wi.sort_order = ? AND (wi.created_at > ? OR (wi.created_at = ? AND wi.id > ?))))
             ORDER BY wi.sort_order ASC, wi.created_at ASC, wi.id ASC
             LIMIT ?`,
          )
            .bind(projectId, afterSort, afterSort, afterCreated, afterCreated, afterId, MAX_PAGE_LIMIT)
            .all<Record<string, unknown>>();
      first = false;
      all.push(...page.results);
      if (page.results.length < MAX_PAGE_LIMIT) break;
      const last = page.results[page.results.length - 1]!;
      afterSort = Number(last.sort_order ?? 0);
      afterCreated = String(last.created_at ?? "");
      afterId = Number(last.id ?? 0);
    }
    return all;
  };

  const loadPortalInvoices = async (): Promise<Record<string, unknown>[]> => {
    const all: Record<string, unknown>[] = [];
    let afterIssued = "";
    let afterId = 0;
    let first = true;
    while (true) {
      const page = first
        ? await env.DB.prepare(
            `SELECT id, series, number, kind, status, issued_at, operation_date, due_at,
                    total_cents, paid_cents, payment_status
             FROM invoices
             WHERE project_id = ? AND status = 'issued'
             ORDER BY issued_at DESC, id DESC
             LIMIT ?`,
          )
            .bind(projectId, MAX_PAGE_LIMIT)
            .all<Record<string, unknown>>()
        : await env.DB.prepare(
            `SELECT id, series, number, kind, status, issued_at, operation_date, due_at,
                    total_cents, paid_cents, payment_status
             FROM invoices
             WHERE project_id = ? AND status = 'issued'
               AND (issued_at < ? OR (issued_at = ? AND id < ?))
             ORDER BY issued_at DESC, id DESC
             LIMIT ?`,
          )
            .bind(projectId, afterIssued, afterIssued, afterId, MAX_PAGE_LIMIT)
            .all<Record<string, unknown>>();
      first = false;
      all.push(...page.results);
      if (page.results.length < MAX_PAGE_LIMIT) break;
      const last = page.results[page.results.length - 1]!;
      afterIssued = String(last.issued_at ?? "");
      afterId = Number(last.id ?? 0);
    }
    return all;
  };

  const [taskRows, invoiceRows] = await Promise.all([loadPortalTasks(), loadPortalInvoices()]);

  const management = normalizeProjectManagement(parseJsonObject(row.management, {}));
  const requests = parseJsonArray<WorkProjectRequest>(row.requests, []).filter(
    (entry) => Number(entry.requester_user_id) === userId,
  );

  const tasks: ClientPortalTask[] = taskRows.map((task) => ({
    id: Number(task.id),
    parent_id: task.parent_id == null ? null : Number(task.parent_id),
    title: String(task.title ?? ""),
    status: String(task.status ?? "inbox") as WorkStatus,
    priority: String(task.priority ?? "normal") as WorkPriority,
    due_date: task.due_date ? toIso(task.due_date) || null : null,
    effective_due_date: toIso(task.effective_due_date) || null,
    review_messages: parseJsonArray<WorkReviewMessage>(task.review_messages, []),
  }));

  const invoices: ClientPortalInvoice[] = invoiceRows.map((inv) => ({
    id: Number(inv.id),
    series: String(inv.series ?? ""),
    number: String(inv.number ?? ""),
    kind: String(inv.kind ?? "complete") as ClientPortalInvoice["kind"],
    status: String(inv.status ?? "issued") as ClientPortalInvoice["status"],
    issued_at: toIso(inv.issued_at),
    operation_date: toIso(inv.operation_date).slice(0, 10),
    due_at: inv.due_at ? toIso(inv.due_at) || null : null,
    total_cents: Number(inv.total_cents ?? 0),
    paid_cents: Number(inv.paid_cents ?? 0),
    payment_status: String(inv.payment_status ?? "pending") as ClientPortalInvoice["payment_status"],
  }));

  return {
    id: projectId,
    uid: String(row.uid ?? ""),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    status: String(row.status ?? "planned") as WorkProject["status"],
    start_date: row.start_date ? toIso(row.start_date) || null : null,
    target_date: row.target_date ? toIso(row.target_date) || null : null,
    logo_data_url: String(row.logo_data_url ?? ""),
    milestones: management.milestones,
    tasks,
    invoices,
    requests,
  };
}

async function portalListProjectsPage(
  env: Env,
  userId: number,
  cursor: string | null,
  limit: number,
): Promise<PaginatedResult<ClientPortalProject>> {
  const decoded = decodeCursor<{ updated_at?: unknown; id?: unknown }>(cursor);
  const clauses = ["access.user_id = ?", "p.status <> 'archived'"];
  const params: unknown[] = [userId];
  if (decoded && typeof decoded.updated_at === "string" && Number.isInteger(Number(decoded.id))) {
    clauses.push("(p.updated_at < ? OR (p.updated_at = ? AND p.id < ?))");
    params.push(decoded.updated_at, decoded.updated_at, Number(decoded.id));
  }
  params.push(limit + 1);
  const rows = await env.DB.prepare(
    `SELECT p.id, p.uid, p.updated_at
     FROM work_projects p
     INNER JOIN project_client_access access ON access.project_id = p.id
     WHERE ${clauses.join(" AND ")}
     ORDER BY p.updated_at DESC, p.id DESC
     LIMIT ?`,
  )
    .bind(...params)
    .all<{ id: number; uid: string; updated_at: string }>();
  const hasMore = rows.results.length > limit;
  const slice = hasMore ? rows.results.slice(0, limit) : rows.results;
  const items = await Promise.all(slice.map((r) => portalGetProject(env, userId, String(r.uid))));
  const last = slice[slice.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor({ updated_at: String(last.updated_at ?? ""), id: Number(last.id) })
      : null;
  return { items, next_cursor: nextCursor, has_more: hasMore };
}

async function portalCreateRequest(
  env: Env,
  user: { id: number; display_name: string },
  reference: string,
  input: Partial<WorkProjectRequest>,
): Promise<WorkProjectRequest> {
  const allowedTypes = new Set(["suggestion", "improvement", "issue", "feature", "question"]);
  const type = allowedTypes.has(String(input.type))
    ? (input.type as WorkProjectRequest["type"])
    : "suggestion";
  const title = String(input.title ?? "").trim().slice(0, 180);
  const description = String(input.description ?? "").trim().slice(0, 5000);
  if (!title || !description) {
    throw new HttpError("Indica un título y una descripción.", 400);
  }

  const ref = String(reference ?? "");
  const row = await env.DB.prepare(
    `SELECT p.id, p.requests
     FROM work_projects p
     INNER JOIN project_client_access access ON access.project_id = p.id
     WHERE access.user_id = ? AND (p.uid = ? OR CAST(p.id AS TEXT) = ?)
     LIMIT 1`,
  )
    .bind(user.id, ref, ref)
    .first<{ id: number; requests: string }>();
  if (!row) throw new HttpError("Proyecto no encontrado o sin acceso.", 404);

  const now = new Date().toISOString();
  const created: WorkProjectRequest = {
    id: randomHex(12),
    type,
    title,
    description,
    requester: user.display_name,
    requester_user_id: Number(user.id),
    priority: (input.priority ?? "normal") as WorkPriority,
    impact: String(input.impact ?? "").slice(0, 1000),
    status: "new",
    reviewer_id: null,
    task_id: null,
    messages: [],
    created_at: now,
    updated_at: now,
  };
  const existing = parseJsonArray<WorkProjectRequest>(row.requests, []);
  await env.DB.prepare(
    "UPDATE work_projects SET requests = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(JSON.stringify([...existing, created]), Number(row.id))
    .run();
  return created;
}

async function portalAddRequestMessage(
  env: Env,
  user: { id: number; display_name: string },
  reference: string,
  requestId: string,
  text: string,
): Promise<WorkProjectRequest> {
  const messageText = String(text ?? "").trim().slice(0, 3000);
  if (!messageText) throw new HttpError("Escribe un mensaje.", 400);

  const ref = String(reference ?? "");
  const row = await env.DB.prepare(
    `SELECT p.id, p.requests
     FROM work_projects p
     INNER JOIN project_client_access access ON access.project_id = p.id
     WHERE access.user_id = ? AND (p.uid = ? OR CAST(p.id AS TEXT) = ?)
     LIMIT 1`,
  )
    .bind(user.id, ref, ref)
    .first<{ id: number; requests: string }>();
  if (!row) throw new HttpError("Proyecto no encontrado o sin acceso.", 404);

  const requests = parseJsonArray<WorkProjectRequest>(row.requests, []);
  const index = requests.findIndex((entry) => entry.id === String(requestId));
  if (index < 0 || Number(requests[index]!.requester_user_id) !== Number(user.id)) {
    throw new HttpError("Solicitud no encontrada.", 404);
  }
  const now = new Date().toISOString();
  const updated: WorkProjectRequest = {
    ...requests[index]!,
    updated_at: now,
    messages: [
      ...(requests[index]!.messages ?? []),
      {
        id: randomHex(10),
        author: user.display_name,
        text: messageText,
        created_at: now,
      },
    ],
  };
  requests[index] = updated;
  await env.DB.prepare(
    "UPDATE work_projects SET requests = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
  )
    .bind(JSON.stringify(requests), Number(row.id))
    .run();
  return updated;
}

async function portalValidateTask(
  env: Env,
  user: { id: number; display_name: string },
  reference: string,
  taskId: number,
  decision: "approved" | "changes_requested",
  message: string,
): Promise<ClientPortalProject> {
  if (decision !== "approved" && decision !== "changes_requested") {
    throw new HttpError("Decisión de validación no válida.", 400);
  }
  const ref = String(reference ?? "");
  const task = await env.DB.prepare(
    `SELECT wi.*
     FROM work_items wi
     INNER JOIN work_projects p ON p.id = wi.project_id
     INNER JOIN project_client_access access ON access.project_id = p.id
     WHERE access.user_id = ? AND wi.id = ?
       AND (p.uid = ? OR CAST(p.id AS TEXT) = ?)
     LIMIT 1`,
  )
    .bind(user.id, taskId, ref, ref)
    .first<Record<string, unknown>>();
  if (!task) throw new HttpError("Tarea no encontrada o sin acceso.", 404);

  const reviews = parseJsonArray<WorkReviewMessage>(task.review_messages, []);
  const latestDecision = [...reviews]
    .reverse()
    .find((entry) =>
      ["internal_approved", "client_approved", "changes_requested"].includes(String(entry?.kind)),
    );
  if (task.status !== "validation" || latestDecision?.kind !== "internal_approved") {
    throw new HttpError("La tarea todavía no está pendiente de validación del cliente.", 409);
  }

  const text = String(message ?? "").trim();
  if (decision === "changes_requested" && !text) {
    throw new HttpError("Indica qué debe corregirse.", 400);
  }

  const nextStatus = decision === "approved" ? "done" : "in_progress";
  const completedAt = nextStatus === "done" ? new Date().toISOString() : null;
  const review: WorkReviewMessage = {
    id: randomHex(12),
    author_id: Number(user.id),
    author_name: user.display_name,
    message: text || "Tarea validada por el cliente.",
    created_at: new Date().toISOString(),
    kind: decision === "approved" ? "client_approved" : "changes_requested",
  };

  await env.DB.prepare(
    `UPDATE work_items
     SET status = ?, completed_at = ?, review_messages = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
  )
    .bind(nextStatus, completedAt, JSON.stringify([...reviews, review]), taskId)
    .run();

  if (task.parent_id != null) {
    await env.DB.prepare(
      `UPDATE work_items
       SET status = CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status NOT IN ('done', 'archived')
         ) THEN 'done'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'validation'
         ) THEN 'validation'
         WHEN EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status = 'in_progress'
         ) THEN 'in_progress'
         ELSE work_items.status
       END,
       completed_at = CASE
         WHEN NOT EXISTS (
           SELECT 1 FROM work_items child
           WHERE child.parent_id = work_items.id AND child.status NOT IN ('done', 'archived')
         ) THEN COALESCE(completed_at, CURRENT_TIMESTAMP)
         ELSE NULL
       END,
       updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
    )
      .bind(Number(task.parent_id))
      .run();
  }

  return portalGetProject(env, user.id, reference);
}

export async function handleWorkPortalRpc(ctx: RpcContext): Promise<unknown> {
  if (!ctx.session) {
    throw new HttpError("Sesión no válida o expirada", 401);
  }
  const user = ctx.session.user;

  if (ctx.cmd.startsWith("portal_")) {
    if (user.role !== "cliente") {
      throw new HttpError("Se requiere un perfil de cliente.", 403);
    }
    switch (ctx.cmd) {
      case "portal_list_projects": {
        const pageArgs = parsePaginationArgs(ctx.args);
        if (pageArgs.paginated) {
          return portalListProjectsPage(ctx.env, user.id, pageArgs.cursor, pageArgs.limit);
        }
        return collectAllKeysetPages((cursor, limit) =>
          portalListProjectsPage(ctx.env, user.id, cursor, limit),
        );
      }
      case "portal_get_project":
        return portalGetProject(ctx.env, user.id, String(ctx.args.reference ?? ""));
      case "portal_create_request":
        return portalCreateRequest(
          ctx.env,
          user,
          String(ctx.args.reference ?? ""),
          (ctx.args.input ?? {}) as Partial<WorkProjectRequest>,
        );
      case "portal_add_request_message":
        return portalAddRequestMessage(
          ctx.env,
          user,
          String(ctx.args.reference ?? ""),
          String(ctx.args.request_id ?? ""),
          String(ctx.args.text ?? ""),
        );
      case "portal_validate_task":
        return portalValidateTask(
          ctx.env,
          user,
          String(ctx.args.reference ?? ""),
          Number(ctx.args.task_id),
          ctx.args.decision === "approved" ? "approved" : "changes_requested",
          String(ctx.args.message ?? ""),
        );
      default:
        throw new HttpError(`Comando de portal no soportado: ${ctx.cmd}`, 400);
    }
  }

  const companyId = await requireActiveCompany(ctx.env, ctx.session.rawUser, ctx.token);

  switch (ctx.cmd) {
    case "list_work_projects": {
      const pageArgs = parsePaginationArgs(ctx.args);
      const statusFilter = ctx.args.status_filter as string | undefined;
      if (pageArgs.paginated) {
        return listWorkProjectsPage(ctx.env, companyId, statusFilter, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listWorkProjectsPage(ctx.env, companyId, statusFilter, cursor, limit),
      );
    }
    case "get_work_project":
      return getWorkProject(
        ctx.env,
        companyId,
        (ctx.args.reference ?? ctx.args.id ?? "") as number | string,
      );
    case "upsert_work_project":
      requireAdminProjectManagement(user);
      return upsertWorkProject(
        ctx.env,
        user,
        companyId,
        (ctx.args.input ?? {}) as WorkProjectInput,
      );
    case "archive_work_project":
      requireAdminProjectManagement(user);
      return archiveWorkProject(ctx.env, companyId, Number(ctx.args.id));
    case "delete_project_work_items":
      requireAdminProjectManagement(user);
      return deleteProjectWorkItems(
        ctx.env,
        companyId,
        Number(ctx.args.project_id),
        Array.isArray(ctx.args.item_ids) ? ctx.args.item_ids.map(Number) : undefined,
      );
    case "list_work_items": {
      const pageArgs = parsePaginationArgs(ctx.args);
      const filters = (ctx.args.filters ?? undefined) as WorkItemFilters | undefined;
      if (pageArgs.paginated) {
        return listWorkItemsPage(ctx.env, companyId, filters, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listWorkItemsPage(ctx.env, companyId, filters, cursor, limit),
      );
    }
    case "upsert_work_item":
      return upsertWorkItem(
        ctx.env,
        user,
        companyId,
        (ctx.args.input ?? {}) as WorkItemInput,
      );
    case "submit_task_for_client_validation":
      return submitTaskForClientValidation(ctx.env, user, companyId, Number(ctx.args.task_id));
    case "archive_work_item":
      return archiveWorkItem(ctx.env, companyId, Number(ctx.args.id));
    case "list_work_categories": {
      const pageArgs = parsePaginationArgs(ctx.args);
      if (pageArgs.paginated) {
        return listWorkCategoriesPage(ctx.env, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listWorkCategoriesPage(ctx.env, companyId, cursor, limit),
      );
    }
    case "upsert_work_category":
      requireAdminCategoryManagement(user);
      return upsertWorkCategory(
        ctx.env,
        companyId,
        (ctx.args.input ?? {}) as { id?: number | null; name?: string; color?: string },
      );
    case "rename_work_category":
      requireAdminCategoryManagement(user);
      if (ctx.args.input && typeof ctx.args.input === "object") {
        const inp = ctx.args.input as { id?: number | null; name?: string; color?: string };
        return upsertWorkCategory(ctx.env, companyId, inp);
      }
      return renameWorkCategory(
        ctx.env,
        companyId,
        Number(ctx.args.id),
        String(ctx.args.name ?? ""),
      );
    case "merge_work_category":
    case "merge_work_categories":
      requireAdminCategoryManagement(user);
      return mergeWorkCategories(
        ctx.env,
        companyId,
        Number(ctx.args.source_category_id ?? ctx.args.sourceId ?? ctx.args.source_id),
        Number(ctx.args.target_category_id ?? ctx.args.targetId ?? ctx.args.target_id),
      );
    case "archive_work_category":
      requireAdminCategoryManagement(user);
      return archiveWorkCategory(ctx.env, companyId, Number(ctx.args.id));
    case "list_work_members": {
      const pageArgs = parsePaginationArgs(ctx.args);
      if (pageArgs.paginated) {
        return listWorkMembersPage(ctx.env, companyId, pageArgs.cursor, pageArgs.limit);
      }
      return collectAllKeysetPages((cursor, limit) =>
        listWorkMembersPage(ctx.env, companyId, cursor, limit),
      );
    }
    case "capture_dashboard_alert":
      return captureDashboardAlert(ctx.env, user, companyId, (ctx.args.input ?? {}) as Record<string, unknown>);
    default:
      throw new HttpError(`Comando de trabajo no soportado: ${ctx.cmd}`, 400);
  }
}
