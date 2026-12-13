# Sales Atlas

Sales Atlas is a Next.js app for searching and editing the provided
`Sales_transactions_2022_2025.csv` file across PostgreSQL and MongoDB. The app
does not create, start, or seed databases automatically. The configuration,
schema, and importer are ready for a developer to run when database setup is
approved.

## Database recommendation

Use **PostgreSQL** for relational queries and a durable replication outbox, and
**MongoDB** for a document-oriented copy of each full sales transaction. The
same typed transaction fields are kept in PostgreSQL `jsonb` and in MongoDB
documents, while PostgreSQL also has indexed columns for common relational
lookups.

The local configuration is Docker Compose based. Docker and the PostgreSQL
`psql` command-line client are required for the setup steps below. No database
container or database was started as part of preparing this app.

## CSV distribution

The supplied file has 18,045 data rows (36 columns), including 45 exact
duplicate rows. These repeated `Transaction_ID` rows have identical field
values and are skipped, leaving 18,000 unique transactions. Any duplicate ID
with differing values causes the import/check to stop rather than silently
choosing a version. The importer assigns the unique records by first appearance
in the CSV, using the zero-based unique-record position modulo three:

| CSV row position | Destination | Rows |
| --- | --- | ---: |
| `index % 3 === 0` | PostgreSQL only | 6,000 |
| `index % 3 === 1` | MongoDB only | 6,000 |
| `index % 3 === 2` | Both databases | 6,000 |

This gives exactly one third in each category for the 18,000 unique
transactions. The mapping is stable as long as the input file's order does not
change. The CSV's `Transaction_ID` is the primary key in PostgreSQL and the
`_id` in MongoDB.
Each transaction starts at version 1. The seed script is idempotent: existing
IDs are not overwritten, so a partially completed import can be run again to
fill missing copies.

## Setup when ready

Run these steps from the `order-management` directory. They are instructions
only; the database services and data are not created until you execute them.

1. Install Node dependencies and copy the example environment file:

   ```powershell
   npm install
   Copy-Item .env.example .env.local
   ```

2. Edit `.env.local`. The checked-in example contains development-only values;
   replace them before using this beyond a local machine. Keep the PostgreSQL
   and MongoDB user/password values consistent with their connection URLs.

3. Start the local database services:

   ```powershell
   docker compose --env-file .env.local up -d
   ```

   This creates the local PostgreSQL and MongoDB containers and persistent
   Docker volumes. To stop the containers without deleting data:

   ```powershell
   docker compose --env-file .env.local down
   ```

4. Create the PostgreSQL tables:

   ```powershell
   $env:DATABASE_URL = (Get-Content .env.local | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1) -replace '^DATABASE_URL=', ''
   psql $env:DATABASE_URL -f .\sql\schema.sql
   ```

5. Check the CSV mapping and exact split without connecting to either database:

   ```powershell
   npm run db:check
   ```

6. Import the CSV:

   ```powershell
   npm run db:seed
   ```

   The command reads the source CSV from the repository root, validates its
   transaction IDs and numeric columns, assigns the three groups, then inserts
   SQL and MongoDB batches. MongoDB indexes are created by the importer. If a
   process fails partway, fix the cause and rerun the same command.

7. Start the Next.js app and open `http://localhost:3000`:

   ```powershell
   npm run dev
   ```

   The health badges and search screen show whether both databases are
   configured and reachable. The `.env.local` file is git-ignored.

## Search and editing

- **All data** reads both stores, merges by `Transaction_ID`, and marks a shared
  item as synced when its versions match.
- **PostgreSQL** and **MongoDB** tabs query that store independently.
- Search is case-insensitive across text values in the transaction; numeric
  MongoDB values match exact numeric searches. A response is limited to 100
  sorted matches so the browser does not download the full dataset at once.
- The Edit dialog currently permits updates to customer name, city, product,
  order status, payment method, quantity, unit price, and sales amount.
  Transactions use optimistic version checks; a stale edit returns a conflict
  instead of overwriting newer data.

Both databases must be available to edit, because the service checks where the
transaction currently exists and prevents conflicting replica versions from
being overwritten.

## Replication protocol

PostgreSQL hosts a durable `replication_outbox` coordinator. Each update
increments the transaction version:

1. A PostgreSQL transaction saves the SQL copy when one exists and creates an
   outbox operation with the expected and new versions.
2. A pending MongoDB operation replaces the MongoDB document only if its
   current version matches the expected version. Reapplying the same version
   is idempotent.
3. On success, the outbox marks the operation delivered and clears its payload.
   The payload is retained only while delivery is pending, so completed
   MongoDB-only records are not kept as sales rows or payload copies in SQL.
4. If MongoDB becomes unavailable after PostgreSQL commits but before the
   version-checked replace completes, the SQL transaction stays saved and the
   pending operation remains durable. An outage during the preflight checks
   prevents an edit from starting. The UI reports pending delivery; use
   **Retry replication** after MongoDB is available. The operation is
   at-least-once, version-checked, and safe to retry.

This is eventual replication, not a distributed ACID transaction. Do not edit
the database directly while an operation is pending. This starter is intended
for local development; add authentication, authorization, input/audit policy,
and production-grade secret management before exposing it to a network.

## Key files

- `compose.yaml` — local PostgreSQL and MongoDB services.
- `.env.example` — local connection variables; copy to ignored `.env.local`.
- `sql/schema.sql` — PostgreSQL tables and indexes.
- `scripts/seed-sales.mjs` — repeatable CSV partition/import tool.
- `src/app/api/` — database health, search/update, and replication endpoints.
