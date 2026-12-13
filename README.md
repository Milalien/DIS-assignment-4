# Sales Atlas

Sales Atlas is a local Next.js application for exploring and editing the sales
transactions in `Sales_transactions_2022_2025.csv`. It stores records in both
PostgreSQL and MongoDB and demonstrates searching across two stores, editing
records, and retryable replication between them.

The app does not start databases or import data automatically. Follow the
instructions below to run it on your own PC.

## What the application does

- **Searches transactions** across both databases, or in PostgreSQL or MongoDB
  individually. Search is case-insensitive across text values; numeric values
  in MongoDB match exact numeric searches. Results are sorted and limited to
  100 per response.
- **Edits transaction fields** including customer name, city, product, order
  status, payment method, quantity, unit price, and sales amount. Optimistic
  version checks prevent stale edits from overwriting newer values.
- **Shows database health** and the replication state of shared transactions.
- **Replicates edits** using a durable PostgreSQL outbox and version-checked,
  retryable updates to MongoDB.

Both databases must be available to edit records. This project is intended for
local development; add authentication, authorization, audit controls, and
production-grade secret management before exposing it to a network.

## How the data is stored

PostgreSQL is used for relational queries and the durable replication outbox.
MongoDB stores a document-oriented copy of each full transaction. The
transaction fields are also stored in PostgreSQL `jsonb`, with indexed columns
for common relational lookups.

The supplied CSV contains 18,045 data rows and 36 columns, including 45 exact
duplicate rows. Exact duplicate records with identical values are skipped,
leaving 18,000 unique transactions. A repeated `Transaction_ID` with different
values causes the import/check to stop rather than choose a version silently.
The unique records are divided by their first appearance in the CSV:

| Zero-based unique-record position | Destination | Rows |
| --- | --- | ---: |
| `index % 3 === 0` | PostgreSQL only | 6,000 |
| `index % 3 === 1` | MongoDB only | 6,000 |
| `index % 3 === 2` | Both databases | 6,000 |

This mapping is stable as long as the CSV order does not change.
`Transaction_ID` is the PostgreSQL primary key and MongoDB `_id`. Each record
starts at version 1. The seed script is idempotent: existing IDs are not
overwritten, so it can be rerun after a partial import to fill missing copies.

## Requirements

- Docker Desktop with Docker Compose
- Node.js and npm
- PostgreSQL `psql` command-line client (for creating the schema)

## Run locally

Open PowerShell at the repository root, then move into the application
directory. Unless a step says otherwise, run the remaining commands from
`order-management`:

```powershell
Set-Location .\order-management
npm install
Copy-Item .env.example .env.local
```

Edit `order-management/.env.local` and set the PostgreSQL and MongoDB
credentials. The checked-in example contains development-only values; replace
them before using this beyond your local machine. Keep the usernames and
passwords consistent with their connection URLs. `.env.local` is git-ignored.

Start the local database services and create the PostgreSQL schema:

```powershell
docker compose --env-file .env.local up -d

$env:DATABASE_URL = (Get-Content .env.local | Where-Object { $_ -match '^DATABASE_URL=' } | Select-Object -First 1) -replace '^DATABASE_URL=', ''
psql $env:DATABASE_URL -f .\sql\schema.sql
```

If port 5432 is already in use on your PC, change the PostgreSQL port mapping
in `compose.yaml` from `"5432:5432"` to `"5433:5432"` and change the port in
`DATABASE_URL` in `.env.local` to `5433`. The left-hand port is the host port;
PostgreSQL continues to use port 5432 inside the container.

Check the CSV split without connecting to either database, then import the
transactions:

```powershell
npm run db:check
npm run db:seed
```

The importer reads the CSV from the repository root, validates transaction IDs
and numeric columns, and inserts batches into PostgreSQL and MongoDB. MongoDB
indexes are created by the importer. If a process fails partway, fix the cause
and rerun `npm run db:seed`.

Start the web application and open [http://localhost:3000](http://localhost:3000):

```powershell
npm run dev
```

The health indicators show whether both databases are configured and
reachable. To stop the database containers without deleting their persistent
data, run this from `order-management`:

```powershell
docker compose --env-file .env.local down
```

## Searching and editing

- **All data** reads both stores, merges by `Transaction_ID`, and marks a
  shared transaction as synced when its versions match.
- **PostgreSQL** and **MongoDB** views query each store independently.
- Search results are limited to 100 sorted matches so the browser does not
  download every transaction at once.
- Edits use optimistic version checks. If another edit has changed a
  transaction, the stale edit returns a conflict rather than overwriting it.

## Replication behavior

PostgreSQL hosts a durable `replication_outbox` coordinator. Each update
increments the transaction version:

1. A PostgreSQL transaction saves the SQL copy when one exists and creates an
   outbox operation with the expected and new versions.
2. The operation replaces the MongoDB document only if its current version
   matches the expected version. Reapplying the same version is idempotent.
3. On success, the outbox marks the operation delivered and clears its
   payload. Payloads are retained only while delivery is pending.
4. If MongoDB becomes unavailable after PostgreSQL commits but before the
   version-checked replacement completes, the SQL update remains saved and the
   pending operation remains durable. The UI reports pending delivery; use
   **Retry replication** after MongoDB is available.

This is at-least-once eventual replication, not a distributed ACID
transaction. Do not edit the database directly while an operation is pending.

## Project files

- `order-management/compose.yaml` — local PostgreSQL and MongoDB services.
- `order-management/.env.example` — example local connection variables.
- `order-management/sql/schema.sql` — PostgreSQL tables and indexes.
- `order-management/scripts/seed-sales.mjs` — repeatable CSV partition/import
  tool.
- `order-management/src/app/api/` — database health, search/update, and
  replication endpoints.
