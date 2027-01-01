import { describe, expect, it } from "vitest";
import { RpcHttpError } from "../api/client";
import type { InvoicePayment } from "../types";
import {
  isConfirmedPaymentRejection,
  submitInvoicePaymentWithRecovery,
} from "./payment-recovery";

describe("invoice payment recovery", () => {
  const baseInvoice = { id: 10, total_cents: 10000, paid_cents: 0 };

  it("distinguishes confirmed 4xx rejections from transport and 5xx ambiguous errors", () => {
    expect(isConfirmedPaymentRejection(new RpcHttpError("El cobro supera el importe pendiente", 409))).toBe(true);
    expect(isConfirmedPaymentRejection(new RpcHttpError("No se pudo recuperar el cobro registrado", 500))).toBe(false);
    expect(isConfirmedPaymentRejection(new TypeError("Failed to fetch"))).toBe(false);
    expect(isConfirmedPaymentRejection(new Error("network connection lost"))).toBe(false);
  });

  it("preserves the operation idempotency key on ambiguous response loss so retrying returns the same payment", async () => {
    const committed: InvoicePayment = {
      id: 42,
      invoice_id: 10,
      company_id: 1,
      amount_cents: 3000,
      paid_at: "2027-01-01T12:00:00Z",
      method: "bank_transfer",
      notes: "",
      created_by: 1,
    };

    const seenKeys: string[] = [];
    let attempt = 0;

    const addInvoicePayment = async (input: { idempotency_key?: string | null }) => {
      seenKeys.push(String(input.idempotency_key ?? ""));
      attempt += 1;
      if (attempt === 1) {
        throw new RpcHttpError("No se pudo recuperar el cobro registrado", 500);
      }
      return committed;
    };

    const first = await submitInvoicePaymentWithRecovery({
      invoice: baseInvoice,
      amountCents: 3000,
      method: "bank_transfer",
      idempotencyKey: "op-key-1",
      addInvoicePayment,
    });

    expect(first.status).toBe("uncertain");
    if (first.status !== "uncertain") throw new Error("expected uncertain");
    expect(first.message).toContain("No se ha podido confirmar el cobro");
    expect(first.idempotencyKey).toBe("op-key-1");

    const retry = await submitInvoicePaymentWithRecovery({
      invoice: baseInvoice,
      amountCents: 3000,
      method: "bank_transfer",
      idempotencyKey: first.idempotencyKey,
      addInvoicePayment,
    });

    expect(retry.status).toBe("confirmed");
    if (retry.status !== "confirmed") throw new Error("expected confirmed");
    expect(retry.payment.id).toBe(42);
    expect(retry.nextIdempotencyKey).not.toBe("op-key-1");
    expect(seenKeys).toEqual(["op-key-1", "op-key-1"]);
  });

  it("rotates idempotency key after a confirmed 4xx rejection", async () => {
    const res = await submitInvoicePaymentWithRecovery({
      invoice: baseInvoice,
      amountCents: 3000,
      method: "card",
      idempotencyKey: "op-key-reject",
      addInvoicePayment: async () => {
        throw new RpcHttpError("El estado o saldo cobrado de la factura cambió concurrentemente", 409);
      },
    });

    expect(res.status).toBe("rejected");
    if (res.status !== "rejected") throw new Error("expected rejected");
    expect(res.nextIdempotencyKey).not.toBe("op-key-reject");
  });
});
