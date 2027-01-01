import type { Invoice, InvoicePayment, InvoicePaymentInput } from "../types";

export type PaymentSubmissionResult =
  | {
      status: "confirmed";
      payment: InvoicePayment;
      nextIdempotencyKey: string;
    }
  | {
      status: "rejected";
      message: string;
      nextIdempotencyKey: string;
    }
  | {
      status: "uncertain";
      message: string;
      idempotencyKey: string;
    };

export function createPaymentOperationKey(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `pay_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Distinguishes deterministic business/validation rejections (HTTP 4xx or local
 * validation errors) from ambiguous transport, timeout, or post-commit 5xx
 * errors where the backend may already have committed the payment.
 */
export function isConfirmedPaymentRejection(error: unknown): boolean {
  const status =
    error && typeof error === "object" && "status" in error
      ? Number((error as { status?: unknown }).status)
      : NaN;
  if (Number.isFinite(status)) {
    return status >= 400 && status < 500;
  }
  if (error instanceof TypeError) return false;
  if (error instanceof Error) {
    if (error.name === "AbortError") return false;
    const msg = error.message;
    if (/No se pudo recuperar|network|fetch|timeout|timed out|aborted|connection|offline|50[0-9]|502|503|504/i.test(msg)) {
      return false;
    }
    return true;
  }
  return false;
}

export async function submitInvoicePaymentWithRecovery(params: {
  invoice: Pick<Invoice, "id" | "total_cents" | "paid_cents">;
  amountCents: number;
  method: InvoicePayment["method"];
  idempotencyKey: string;
  addInvoicePayment: (input: InvoicePaymentInput) => Promise<InvoicePayment>;
}): Promise<PaymentSubmissionResult> {
  const { invoice, amountCents, method, idempotencyKey, addInvoicePayment } = params;
  const pending = invoice.total_cents - invoice.paid_cents;
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return {
      status: "rejected",
      message: "Introduce un importe válido mayor que cero.",
      nextIdempotencyKey: idempotencyKey,
    };
  }
  if (amountCents > pending) {
    return {
      status: "rejected",
      message: "El cobro supera el importe pendiente.",
      nextIdempotencyKey: idempotencyKey,
    };
  }

  try {
    const payment = await addInvoicePayment({
      invoice_id: invoice.id,
      amount_cents: amountCents,
      method,
      idempotency_key: idempotencyKey,
    });
    return {
      status: "confirmed",
      payment,
      nextIdempotencyKey: createPaymentOperationKey(),
    };
  } catch (error) {
    if (isConfirmedPaymentRejection(error)) {
      return {
        status: "rejected",
        message: error instanceof Error ? error.message : "No se pudo registrar el cobro",
        nextIdempotencyKey: createPaymentOperationKey(),
      };
    }
    return {
      status: "uncertain",
      message:
        "No se ha podido confirmar el cobro. Consulta el saldo y los cobros registrados antes de repetir la operación.",
      idempotencyKey,
    };
  }
}
