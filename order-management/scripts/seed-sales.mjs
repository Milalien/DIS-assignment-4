import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse/sync";
import { MongoClient } from "mongodb";
import pg from "pg";

const { Pool } = pg;
const csvPath = fileURLToPath(
  new URL("../../Sales_transactions_2022_2025.csv", import.meta.url),
);
const fieldDefinitionsPath = fileURLToPath(
  new URL("../src/lib/sales-fields.json", import.meta.url),
);
const batchSize = 500;

function mapCsvRow(row, fieldDefinitions, rowNumber) {
  const transaction = {};
  for (const [csvField, property, kind] of fieldDefinitions) {
    const rawValue = row[csvField]?.trim() ?? "";
    if (kind === "nullableString" && rawValue === "") {
      transaction[property] = null;
    } else if (kind === "number" || kind === "nullableNumber") {
      if (rawValue === "") {
        if (kind === "nullableNumber") {
          transaction[property] = null;
          continue;
        }
        throw new Error(
          `Missing number in CSV row ${rowNumber}, column ${csvField}.`,
        );
      }
      const numberValue = Number(rawValue);
      if (!Number.isFinite(numberValue)) {
        throw new Error(
          `Invalid number in CSV row ${rowNumber}, column ${csvField}.`,
        );
      }
      transaction[property] = numberValue;
    } else {
      transaction[property] = rawValue;
    }
  }
  for (const requiredField of [
    "transactionId",
    "orderId",
    "customerId",
    "orderDate",
  ]) {
    if (!transaction[requiredField]) {
      throw new Error(`CSV row ${rowNumber} has no ${requiredField}.`);
    }
  }
  return transaction;
}

function batches(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) {
    result.push(values.slice(index, index + size));
  }
  return result;
}

async function seedPostgres(pool, records) {
  let inserted = 0;
  for (const batch of batches(records, batchSize)) {
    const values = [];
    const rows = batch.map((transaction, index) => {
      const offset = index * 9;
      values.push(
        transaction.transactionId,
        transaction.orderId,
        transaction.customerId,
        transaction.customerName,
        transaction.orderDate,
        transaction.productName,
        transaction.city,
        1,
        JSON.stringify(transaction),
      );
      return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}::jsonb)`;
    });
    const result = await pool.query(
      `INSERT INTO sales_transactions
         (transaction_id, order_id, customer_id, customer_name, order_date,
          product_name, city, version, data)
       VALUES ${rows.join(", ")}
       ON CONFLICT (transaction_id) DO NOTHING`,
      values,
    );
    inserted += result.rowCount ?? 0;
  }
  return inserted;
}

async function seedMongo(collection, records) {
  let inserted = 0;
  for (const batch of batches(records, batchSize)) {
    const result = await collection.bulkWrite(
      batch.map((transaction) => ({
        updateOne: {
          filter: { _id: transaction.transactionId },
          update: {
            $setOnInsert: {
              ...transaction,
              _id: transaction.transactionId,
              version: 1,
            },
          },
          upsert: true,
        },
      })),
      { ordered: true },
    );
    inserted += result.upsertedCount;
  }
  return inserted;
}

async function main() {
  const [csv, fieldDefinitionsText] = await Promise.all([
    readFile(csvPath, "utf8"),
    readFile(fieldDefinitionsPath, "utf8"),
  ]);
  const fieldDefinitions = JSON.parse(fieldDefinitionsText);
  const rows = parse(csv, {
    columns: true,
    bom: true,
    skip_empty_lines: true,
  });
  if (rows.length === 0) {
    throw new Error("The CSV file contains no data rows.");
  }

  const recordsById = new Map();
  const uniqueRecords = [];
  let duplicateRows = 0;
  for (const [index, row] of rows.entries()) {
    const transaction = mapCsvRow(row, fieldDefinitions, index + 2);
    const existing = recordsById.get(transaction.transactionId);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(transaction)) {
        throw new Error(
          `Transaction_ID ${transaction.transactionId} has conflicting CSV rows.`,
        );
      }
      duplicateRows += 1;
      continue;
    }
    recordsById.set(transaction.transactionId, transaction);
    uniqueRecords.push(transaction);
  }

  const sqlOnly = [];
  const mongoOnly = [];
  const shared = [];
  for (const [index, transaction] of uniqueRecords.entries()) {
    if (index % 3 === 0) {
      sqlOnly.push(transaction);
    } else if (index % 3 === 1) {
      mongoOnly.push(transaction);
    } else {
      shared.push(transaction);
    }
  }

  const counts = [
    `CSV rows: ${rows.length}`,
    `Unique transactions: ${uniqueRecords.length}`,
    `Identical duplicate rows skipped: ${duplicateRows}`,
    `SQL-only rows: ${sqlOnly.length}`,
    `MongoDB-only rows: ${mongoOnly.length}`,
    `Shared rows: ${shared.length}`,
  ];
  if (process.argv.includes("--dry-run")) {
    console.log([...counts, "Dry run only; no database connections were made."].join("\n"));
    return;
  }

  const databaseUrl = process.env.DATABASE_URL;
  const mongoUri = process.env.MONGODB_URI;
  if (!databaseUrl || !mongoUri) {
    throw new Error(
      "Set DATABASE_URL and MONGODB_URI in .env.local before importing.",
    );
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const client = new MongoClient(mongoUri);
  try {
    await client.connect();
    const database = client.db(process.env.MONGODB_DB ?? "sales");
    const collection = database.collection(
      process.env.MONGODB_COLLECTION ?? "sales_transactions",
    );
    await collection.createIndexes([
      { key: { orderId: 1 }, name: "order_id_idx" },
      { key: { customerId: 1 }, name: "customer_id_idx" },
      { key: { orderDate: 1 }, name: "order_date_idx" },
      { key: { productId: 1 }, name: "product_id_idx" },
    ]);

    const sqlCount = await seedPostgres(pool, [...sqlOnly, ...shared]);
    const mongoCount = await seedMongo(collection, [...mongoOnly, ...shared]);
    console.log(
      [
        ...counts,
        `Inserted into PostgreSQL: ${sqlCount}`,
        `Inserted into MongoDB: ${mongoCount}`,
        "Existing transaction IDs were left unchanged; re-running safely fills missing copies.",
      ].join("\n"),
    );
  } finally {
    await Promise.all([pool.end(), client.close()]);
  }
}

main().catch((error) => {
  console.error("Sales CSV import failed:", error);
  process.exitCode = 1;
});
