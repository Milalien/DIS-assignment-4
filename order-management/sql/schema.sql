CREATE TABLE IF NOT EXISTS sales_transactions (
  transaction_id text PRIMARY KEY,
  order_id text NOT NULL,
  customer_id text NOT NULL,
  customer_name text NOT NULL,
  order_date date NOT NULL,
  product_name text NOT NULL,
  city text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  data jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS sales_transactions_order_id_idx
  ON sales_transactions (order_id);
CREATE INDEX IF NOT EXISTS sales_transactions_customer_id_idx
  ON sales_transactions (customer_id);
CREATE INDEX IF NOT EXISTS sales_transactions_order_date_idx
  ON sales_transactions (order_date);

CREATE TABLE IF NOT EXISTS replication_outbox (
  operation_id uuid PRIMARY KEY,
  transaction_id text NOT NULL,
  expected_version integer NOT NULL CHECK (expected_version > 0),
  version integer NOT NULL CHECK (version = expected_version + 1),
  payload jsonb,
  status text NOT NULL CHECK (status IN ('pending', 'delivered')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  CHECK (
    (status = 'pending' AND payload IS NOT NULL) OR
    (status = 'delivered' AND payload IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS replication_outbox_pending_idx
  ON replication_outbox (created_at, operation_id)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS replication_outbox_transaction_idx
  ON replication_outbox (transaction_id, status);
