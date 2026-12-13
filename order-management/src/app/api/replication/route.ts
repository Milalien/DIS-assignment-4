import { flushReplication } from "@/lib/transactions";

export async function POST() {
  try {
    const result = await flushReplication();
    return Response.json(result, {
      status: result.failures.length > 0 ? 503 : 200,
    });
  } catch (error) {
    console.error("Replication retry failed:", error);
    return Response.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Could not retry pending replications.",
      },
      { status: 503 },
    );
  }
}
