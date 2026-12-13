import { MongoClient, type Collection } from "mongodb";
import { Pool } from "pg";
import type { SalesTransaction } from "@/lib/sales";

interface DatabaseGlobals {
  postgresPool?: Pool;
  mongoClient?: MongoClient;
}

const databaseGlobals = globalThis as typeof globalThis & DatabaseGlobals;

export function getPostgresPool(): Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is not set. Follow the local setup instructions.");
  }

  if (!databaseGlobals.postgresPool) {
    databaseGlobals.postgresPool = new Pool({ connectionString });
  }
  return databaseGlobals.postgresPool;
}

export async function getMongoCollection(): Promise<
  Collection<SalesTransaction & { _id: string; version: number }>
> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI is not set. Follow the local setup instructions.");
  }

  if (!databaseGlobals.mongoClient) {
    databaseGlobals.mongoClient = new MongoClient(uri);
  }
  const database = databaseGlobals.mongoClient.db(
    process.env.MONGODB_DB ?? "sales",
  );
  return database.collection<SalesTransaction & { _id: string; version: number }>(
    process.env.MONGODB_COLLECTION ?? "sales_transactions",
  );
}

