import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Collection, Filter } from "mongodb";
import {
  getMongoCollection,
  getPostgresPool,
} from "@/lib/databases";
import type {
  EditableTransactionField,
  ReplicationOperation,
  SalesTransaction,
  TransactionResult,
} from "@/lib/sales";

const RESULT_LIMIT = 100;

export type TransactionSource = "all" | "postgres" | "mongodb";

interface PostgresTransactionRow {
  data: SalesTransaction;
  version: number;
}

interface MongoTransactionDocument extends SalesTransaction {
  _id: string;
  version: number;
}

interface PendingOperationRow extends ReplicationOperation {
  created_at: Date;
}

export interface ReplicationSummary {
  delivered: number;
  failures: { operationId: string; transactionId: string; message: string }[];
}

export class TransactionConflictError extends Error {}

export class ReplicationPendingError extends Error {}

function mongoTransactionData(
  document: MongoTransactionDocument,
): SalesTransaction {
  const { _id, version, ...transaction } = document;
  void _id;
  void version;
  return transaction;
}

function sortedObject(value: SalesTransaction): SalesTransaction {
  return Object.fromEntries(
    Object.entries(value).sort(([left], [right]) => left.localeCompare(right)),
  ) as SalesTransaction;
}

export function isTransactionSource(value: string | null): value is TransactionSource {
  return value === "all" || value === "postgres" || value === "mongodb";
}

function fromPostgresRow(row: PostgresTransactionRow): TransactionResult {
  return {
    transaction: row.data,
    version: row.version,
    sources: ["postgres"],
    replicationState: "single",
  };
}

function fromMongoDocument(document: MongoTransactionDocument): TransactionResult {
  return {
    transaction: mongoTransactionData(document),
    version: document.version,
    sources: ["mongodb"],
    replicationState: "single",
  };
}

async function findPostgresTransactions(
  query: string,
): Promise<TransactionResult[]> {
  const result = await getPostgresPool().query<PostgresTransactionRow>(
    `SELECT data, version
       FROM sales_transactions
      WHERE $1 = '' OR position(lower($1) in lower(data::text)) > 0
      ORDER BY transaction_id
      LIMIT $2`,
    [query, RESULT_LIMIT + 1],
  );
  return result.rows.map(fromPostgresRow);
}

async function findMongoTransactions(
  query: string,
): Promise<TransactionResult[]> {
  const collection = await getMongoCollection();
  const filter: Filter<MongoTransactionDocument> = query
    ? {
        $or: [
          ...[
            "transactionId",
            "orderId",
            "customerId",
            "customerName",
            "customerGender",
            "customerSegment",
            "orderDate",
            "orderTime",
            "salesChannel",
            "storeId",
            "storeName",
            "country",
            "region",
            "city",
            "productId",
            "productName",
            "productCategory",
            "productSubcategory",
            "paymentMethod",
            "orderStatus",
            "shippingMethod",
            "returnFlag",
            "returnReason",
            "salesRepresentative",
            "promotionCode",
          ].map((field) => ({
            [field]: { $regex: escapeRegex(query), $options: "i" },
          })),
          ...(Number.isFinite(Number(query))
            ? [
                {
                  $or: [
                    "customerAge",
                    "quantity",
                    "unitPrice",
                    "discountPercentage",
                    "salesAmount",
                    "costAmount",
                    "profit",
                    "deliveryDays",
                    "customerRating",
                    "inventoryLevel",
                    "orderYear",
                  ].map((field) => ({ [field]: Number(query) })),
                },
              ]
            : []),
        ],
      }
    : {};

  const documents = await collection
    .find(filter)
    .sort({ transactionId: 1 })
    .limit(RESULT_LIMIT + 1)
    .toArray();
  return documents.map(fromMongoDocument);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function searchTransactions(
  source: TransactionSource,
  query: string,
): Promise<{ records: TransactionResult[]; truncated: boolean }> {
  if (source === "postgres") {
    const records = await findPostgresTransactions(query);
    return {
      records: records.slice(0, RESULT_LIMIT),
      truncated: records.length > RESULT_LIMIT,
    };
  }
  if (source === "mongodb") {
    const records = await findMongoTransactions(query);
    return {
      records: records.slice(0, RESULT_LIMIT),
      truncated: records.length > RESULT_LIMIT,
    };
  }

  const [postgresRecords, mongoRecords] = await Promise.all([
    findPostgresTransactions(query),
    findMongoTransactions(query),
  ]);
  const merged = new Map<string, TransactionResult>();
  for (const record of [...postgresRecords, ...mongoRecords]) {
    const id = record.transaction.transactionId;
    const existing = merged.get(id);
    if (!existing) {
      merged.set(id, record);
      continue;
    }

    const sources = [...new Set([...existing.sources, ...record.sources])];
    const newest = record.version > existing.version ? record : existing;
    merged.set(id, {
      ...newest,
      sources,
      replicationState:
        existing.version === record.version ? "synced" : "pending",
    });
  }

  const records = [...merged.values()].sort((left, right) =>
    left.transaction.transactionId.localeCompare(right.transaction.transactionId),
  );
  return {
    records: records.slice(0, RESULT_LIMIT),
    truncated:
      records.length > RESULT_LIMIT ||
      postgresRecords.length > RESULT_LIMIT ||
      mongoRecords.length > RESULT_LIMIT,
  };
}

async function savePostgresTransaction(
  client: PoolClient,
  transaction: SalesTransaction,
  version: number,
): Promise<void> {
  await client.query(
    `INSERT INTO sales_transactions
       (transaction_id, order_id, customer_id, customer_name, order_date,
        product_name, city, version, data)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (transaction_id) DO UPDATE SET
       order_id = EXCLUDED.order_id,
       customer_id = EXCLUDED.customer_id,
       customer_name = EXCLUDED.customer_name,
       order_date = EXCLUDED.order_date,
       product_name = EXCLUDED.product_name,
       city = EXCLUDED.city,
       version = EXCLUDED.version,
       data = EXCLUDED.data`,
    [
      transaction.transactionId,
      transaction.orderId,
      transaction.customerId,
      transaction.customerName,
      transaction.orderDate,
      transaction.productName,
      transaction.city,
      version,
      JSON.stringify(transaction),
    ],
  );
}

async function updateMongoReplica(
  collection: Collection<MongoTransactionDocument>,
  operation: ReplicationOperation,
): Promise<void> {
  const current = await collection.findOne({ _id: operation.transaction_id });
  if (!current) {
    throw new Error("The MongoDB replica no longer exists.");
  }
  if (
    current.version === operation.version &&
    JSON.stringify(sortedObject(mongoTransactionData(current))) ===
      JSON.stringify(sortedObject(operation.payload))
  ) {
    return;
  }
  if (current.version !== operation.expected_version) {
    throw new TransactionConflictError(
      `MongoDB is at version ${current.version}; this operation expects version ${operation.expected_version}.`,
    );
  }

  const { matchedCount } = await collection.replaceOne(
    { _id: operation.transaction_id, version: operation.expected_version },
    {
      ...operation.payload,
      version: operation.version,
    },
  );
  if (matchedCount !== 1) {
    throw new TransactionConflictError(
      "MongoDB changed during replication. Retry after inspecting the replica state.",
    );
  }
}

export async function flushReplication(): Promise<ReplicationSummary> {
  const pool = getPostgresPool();
  const pending = await pool.query<PendingOperationRow>(
    `SELECT operation_id, transaction_id, expected_version, version, payload, created_at
       FROM replication_outbox
      WHERE status = 'pending'
      ORDER BY created_at, operation_id
      LIMIT 100`,
  );
  const summary: ReplicationSummary = { delivered: 0, failures: [] };

  for (const operation of pending.rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        [`replication:${operation.operation_id}`],
      );
      const current = await client.query<PendingOperationRow>(
        `SELECT operation_id, transaction_id, expected_version, version, payload, created_at
           FROM replication_outbox
          WHERE operation_id = $1 AND status = 'pending'
          FOR UPDATE`,
        [operation.operation_id],
      );
      if (current.rowCount === 0) {
        await client.query("COMMIT");
        continue;
      }

      const mongoCollection = await getMongoCollection();
      await updateMongoReplica(mongoCollection, current.rows[0]);
      await client.query(
        `UPDATE replication_outbox
            SET status = 'delivered', payload = NULL,
                processed_at = now(), last_error = NULL
          WHERE operation_id = $1`,
        [operation.operation_id],
      );
      await client.query("COMMIT");
      summary.delivered += 1;
    } catch (error) {
      await client.query("ROLLBACK");
      const message =
        error instanceof Error ? error.message : "Unknown replication error.";
      await pool.query(
        `UPDATE replication_outbox
            SET attempts = attempts + 1, last_error = $2
          WHERE operation_id = $1 AND status = 'pending'`,
        [operation.operation_id, message],
      );
      summary.failures.push({
        operationId: operation.operation_id,
        transactionId: operation.transaction_id,
        message,
      });
    } finally {
      client.release();
    }
  }
  return summary;
}

export async function updateTransaction(
  transactionId: string,
  expectedVersion: number,
  changes: Partial<Pick<SalesTransaction, EditableTransactionField>>,
): Promise<{
  transaction: SalesTransaction;
  version: number;
  replication: "synced" | "queued";
  replicationError?: string;
}> {
  const pool = getPostgresPool();
  const initialFlush = await flushReplication();
  if (initialFlush.failures.length > 0) {
    throw new ReplicationPendingError(
      "A previous replication is still pending. Retry replication before making another edit.",
    );
  }

  const client = await pool.connect();
  let updatedTransaction: SalesTransaction;
  const operationId = randomUUID();
  let hasMongoReplica = false;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `transaction:${transactionId}`,
    ]);

    const pending = await client.query(
      `SELECT 1
         FROM replication_outbox
        WHERE transaction_id = $1 AND status = 'pending'
        LIMIT 1`,
      [transactionId],
    );
    if (pending.rowCount) {
      throw new ReplicationPendingError(
        "This transaction has an earlier update awaiting replication.",
      );
    }

    const sqlResult = await client.query<PostgresTransactionRow>(
      `SELECT data, version
         FROM sales_transactions
        WHERE transaction_id = $1
        FOR UPDATE`,
      [transactionId],
    );
    const collection = await getMongoCollection();
    const mongoResult = await collection.findOne({ _id: transactionId });
    if (!sqlResult.rowCount && !mongoResult) {
      throw new Error("Transaction not found.");
    }

    if (
      sqlResult.rowCount &&
      mongoResult &&
      sqlResult.rows[0].version !== mongoResult.version
    ) {
      throw new TransactionConflictError(
        "The SQL and MongoDB copies have different versions. Retry replication before editing.",
      );
    }

    const currentVersion = sqlResult.rowCount
      ? sqlResult.rows[0].version
      : mongoResult!.version;
    if (currentVersion !== expectedVersion) {
      throw new TransactionConflictError(
        "This transaction changed since it was opened. Refresh and try again.",
      );
    }

    const currentTransaction = sqlResult.rowCount
      ? sqlResult.rows[0].data
      : mongoTransactionData(mongoResult!);
    updatedTransaction = { ...currentTransaction, ...changes };
    const nextVersion = currentVersion + 1;
    hasMongoReplica = Boolean(mongoResult);

    if (sqlResult.rowCount) {
      await savePostgresTransaction(client, updatedTransaction, nextVersion);
    }
    await client.query(
      `INSERT INTO replication_outbox
         (operation_id, transaction_id, expected_version, version, payload, status)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
      [
        operationId,
        transactionId,
        currentVersion,
        nextVersion,
        hasMongoReplica ? JSON.stringify(updatedTransaction) : null,
        hasMongoReplica ? "pending" : "delivered",
      ],
    );
    await client.query("COMMIT");

    if (!hasMongoReplica) {
      return {
        transaction: updatedTransaction,
        version: nextVersion,
        replication: "synced",
      };
    }
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const replication = await flushReplication();
  if (replication.failures.length) {
    return {
      transaction: updatedTransaction!,
      version: expectedVersion + 1,
      replication: "queued",
      replicationError: replication.failures[0].message,
    };
  }
  return {
    transaction: updatedTransaction!,
    version: expectedVersion + 1,
    replication: "synced",
  };
}
