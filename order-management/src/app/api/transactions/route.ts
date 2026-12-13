import {
  isTransactionSource,
  searchTransactions,
  TransactionConflictError,
  ReplicationPendingError,
  updateTransaction,
} from "@/lib/transactions";
import type {
  EditableTransactionField,
  SalesTransaction,
} from "@/lib/sales";

const editableStringFields = [
  "customerName",
  "city",
  "productName",
  "orderStatus",
  "paymentMethod",
] as const satisfies readonly EditableTransactionField[];

const editableNumberFields = [
  "quantity",
  "unitPrice",
  "salesAmount",
] as const satisfies readonly EditableTransactionField[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseChanges(
  value: unknown,
): Partial<Pick<SalesTransaction, EditableTransactionField>> {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new Error("Provide at least one editable field.");
  }

  const changes: Record<string, string | number> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    if (
      editableStringFields.includes(key as (typeof editableStringFields)[number])
    ) {
      if (
        typeof fieldValue !== "string" ||
        fieldValue.trim().length === 0 ||
        fieldValue.length > 120
      ) {
        throw new Error(`${key} must be a non-empty string of at most 120 characters.`);
      }
      changes[key] = fieldValue.trim();
      continue;
    }

    if (
      editableNumberFields.includes(key as (typeof editableNumberFields)[number])
    ) {
      if (
        typeof fieldValue !== "number" ||
        !Number.isFinite(fieldValue) ||
        fieldValue < 0 ||
        (key === "quantity" &&
          (fieldValue === 0 || !Number.isInteger(fieldValue)))
      ) {
        throw new Error(`${key} must be a valid non-negative number.`);
      }
      changes[key] = fieldValue;
      continue;
    }

    throw new Error(`${key} cannot be edited.`);
  }

  return changes as Partial<Pick<SalesTransaction, EditableTransactionField>>;
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const sourceParam = searchParams.get("source") ?? "all";
  if (!isTransactionSource(sourceParam)) {
    return Response.json(
      { error: "source must be all, postgres, or mongodb." },
      { status: 400 },
    );
  }
  const query = (searchParams.get("q") ?? "").trim();
  if (query.length > 100) {
    return Response.json(
      { error: "Search terms must be 100 characters or fewer." },
      { status: 400 },
    );
  }

  try {
    const result = await searchTransactions(sourceParam, query);
    return Response.json(result);
  } catch (error) {
    console.error("Transaction search failed:", error);
    return Response.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Could not search the configured databases.",
      },
      { status: 503 },
    );
  }
}

export async function PATCH(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  if (!isRecord(body)) {
    return Response.json({ error: "Request body must be an object." }, { status: 400 });
  }
  const { transactionId, expectedVersion } = body;
  if (
    typeof transactionId !== "string" ||
    transactionId.trim().length === 0 ||
    transactionId.length > 100 ||
    typeof expectedVersion !== "number" ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    return Response.json(
      { error: "transactionId and a positive expectedVersion are required." },
      { status: 400 },
    );
  }

  let changes: Partial<Pick<SalesTransaction, EditableTransactionField>>;
  try {
    changes = parseChanges(body.changes);
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Invalid changes." },
      { status: 400 },
    );
  }

  try {
    const result = await updateTransaction(
      transactionId.trim(),
      expectedVersion,
      changes,
    );
    return Response.json(result, {
      status: result.replication === "queued" ? 202 : 200,
    });
  } catch (error) {
    if (error instanceof TransactionConflictError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof ReplicationPendingError) {
      return Response.json({ error: error.message }, { status: 503 });
    }
    if (error instanceof Error && error.message === "Transaction not found.") {
      return Response.json({ error: error.message }, { status: 404 });
    }
    console.error("Transaction update failed:", error);
    return Response.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Could not update the transaction.",
      },
      { status: 503 },
    );
  }
}
