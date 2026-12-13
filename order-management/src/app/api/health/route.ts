import { getMongoCollection, getPostgresPool } from "@/lib/databases";

interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  error?: string;
}

async function checkPostgres(): Promise<
  DatabaseStatus & { pendingReplications?: number }
> {
  if (!process.env.DATABASE_URL) {
    return {
      configured: false,
      connected: false,
      error: "DATABASE_URL is not set.",
    };
  }
  try {
    const pool = getPostgresPool();
    await pool.query("SELECT 1");
    const result = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM replication_outbox WHERE status = 'pending'",
    );
    return {
      configured: true,
      connected: true,
      pendingReplications: Number(result.rows[0].count),
    };
  } catch (error) {
    console.error("PostgreSQL health check failed:", error);
    return {
      configured: true,
      connected: false,
      error:
        error instanceof Error
          ? error.message
          : "Could not connect to PostgreSQL.",
    };
  }
}

async function checkMongo(): Promise<DatabaseStatus> {
  if (!process.env.MONGODB_URI) {
    return {
      configured: false,
      connected: false,
      error: "MONGODB_URI is not set.",
    };
  }
  try {
    const collection = await getMongoCollection();
    await collection.estimatedDocumentCount();
    return { configured: true, connected: true };
  } catch (error) {
    console.error("MongoDB health check failed:", error);
    return {
      configured: true,
      connected: false,
      error:
        error instanceof Error ? error.message : "Could not connect to MongoDB.",
    };
  }
}

export async function GET(request: Request) {
  const path = new URL(request.url).pathname;
  const [postgres, mongodb] = await Promise.all([checkPostgres(), checkMongo()]);
  return Response.json({
    postgres,
    mongodb,
    ready: postgres.connected && mongodb.connected,
    path,
    checkedAt: new Date().toISOString(),
  });
}
