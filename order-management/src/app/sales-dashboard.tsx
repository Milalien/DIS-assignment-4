"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import type { TransactionResult } from "@/lib/sales";

type Source = "all" | "postgres" | "mongodb";

interface DatabaseStatus {
  configured: boolean;
  connected: boolean;
  error?: string;
  pendingReplications?: number;
}

interface ApiHealth {
  postgres: DatabaseStatus;
  mongodb: DatabaseStatus;
  ready: boolean;
}

interface SearchResponse {
  records: TransactionResult[];
  truncated: boolean;
}

interface EditForm {
  customerName: string;
  city: string;
  productName: string;
  quantity: string;
  unitPrice: string;
  salesAmount: string;
  orderStatus: string;
  paymentMethod: string;
}

const sourceOptions: { id: Source; label: string }[] = [
  { id: "all", label: "All data" },
  { id: "postgres", label: "PostgreSQL" },
  { id: "mongodb", label: "MongoDB" },
];

const emptyHealth: ApiHealth = {
  postgres: { configured: false, connected: false },
  mongodb: { configured: false, connected: false },
  ready: false,
};

async function responseError(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
  ) {
    return body.error;
  }
  return `Request failed (${response.status}).`;
}

function makeEditForm(record: TransactionResult): EditForm {
  return {
    customerName: record.transaction.customerName,
    city: record.transaction.city,
    productName: record.transaction.productName,
    quantity: String(record.transaction.quantity),
    unitPrice: String(record.transaction.unitPrice),
    salesAmount: String(record.transaction.salesAmount),
    orderStatus: record.transaction.orderStatus,
    paymentMethod: record.transaction.paymentMethod,
  };
}

export default function SalesDashboard() {
  const [source, setSource] = useState<Source>("all");
  const [query, setQuery] = useState("");
  const [records, setRecords] = useState<TransactionResult[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [health, setHealth] = useState<ApiHealth>(emptyHealth);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState<TransactionResult | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [saving, setSaving] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const refreshHealth = useCallback(async () => {
    try {
      const response = await fetch("/api/health", { cache: "no-store" });
      if (!response.ok) {
        throw new Error(await responseError(response));
      }
      setHealth((await response.json()) as ApiHealth);
    } catch (healthError) {
      setHealth(emptyHealth);
      setError(
        healthError instanceof Error
          ? healthError.message
          : "Could not check database status.",
      );
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshHealth();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshHealth]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams({ source, q: query });
        const response = await fetch(`/api/transactions?${params}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(await responseError(response));
        }
        const result = (await response.json()) as SearchResponse;
        setRecords(result.records);
        setTruncated(result.truncated);
      } catch (searchError) {
        if (!controller.signal.aborted) {
          setRecords([]);
          setTruncated(false);
          setError(
            searchError instanceof Error
              ? searchError.message
              : "Could not search the databases.",
          );
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, source, notice]);

  function startEditing(record: TransactionResult) {
    setEditing(record);
    setEditForm(makeEditForm(record));
    setNotice("");
  }

  function closeEditor() {
    setEditing(null);
    setEditForm(null);
  }

  async function saveTransaction(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || !editForm) {
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/transactions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transactionId: editing.transaction.transactionId,
          expectedVersion: editing.version,
          changes: {
            customerName: editForm.customerName,
            city: editForm.city,
            productName: editForm.productName,
            quantity: Number(editForm.quantity),
            unitPrice: Number(editForm.unitPrice),
            salesAmount: Number(editForm.salesAmount),
            orderStatus: editForm.orderStatus,
            paymentMethod: editForm.paymentMethod,
          },
        }),
      });
      const result = (await response.json()) as {
        error?: string;
        replication?: "synced" | "queued";
        replicationError?: string;
      };
      if (!response.ok && response.status !== 202) {
        throw new Error(result.error ?? `Update failed (${response.status}).`);
      }
      if (result.replication === "queued") {
        setNotice(
          `Saved as version ${editing.version + 1}; replication is queued${
            result.replicationError ? `: ${result.replicationError}` : "."
          }`,
        );
      } else {
        setNotice("Changes saved and replicated.");
      }
      closeEditor();
      await refreshHealth();
    } catch (saveError) {
      setError(
        saveError instanceof Error ? saveError.message : "Could not save changes.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function retryReplication() {
    setRetrying(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/replication", { method: "POST" });
      const result = (await response.json()) as {
        delivered?: number;
        failures?: { message: string }[];
        error?: string;
      };
      if (!response.ok) {
        const details =
          result.failures?.map((failure) => failure.message).join("; ") ??
          result.error;
        throw new Error(details || `Replication retry failed (${response.status}).`);
      }
      setNotice(
        result.delivered
          ? `${result.delivered} pending change${result.delivered === 1 ? "" : "s"} replicated.`
          : "No pending changes to replicate.",
      );
      await refreshHealth();
    } catch (retryError) {
      setError(
        retryError instanceof Error
          ? retryError.message
          : "Could not retry replication.",
      );
      await refreshHealth();
    } finally {
      setRetrying(false);
    }
  }

  const pendingCount = health.postgres.pendingReplications ?? 0;
  const databasesReady = health.postgres.connected && health.mongodb.connected;

  return (
    <main className="dashboard">
      <header className="topbar">
        <Link className="brand" href="/" aria-label="Sales Atlas home">
          <span className="brand-mark" aria-hidden="true">
            S
          </span>
          <span>Sales Atlas</span>
        </Link>
        <a className="docs-link" href="#database-setup">
          Setup guide <span aria-hidden="true">↗</span>
        </a>
      </header>

      <section className="hero">
        <div>
          <p className="eyebrow">TRANSACTION EXPLORER</p>
          <h1>Sales, in one place.</h1>
          <p className="hero-copy">
            Search across PostgreSQL and MongoDB, inspect each store, and keep
            shared records in sync.
          </p>
        </div>
        <div className={`connection-card ${databasesReady ? "is-ready" : ""}`}>
          <span className="connection-indicator" />
          <div>
            <strong>{databasesReady ? "Databases connected" : "Setup required"}</strong>
            <span>
              {pendingCount
                ? `${pendingCount} replication${pendingCount === 1 ? "" : "s"} pending`
                : "PostgreSQL + MongoDB"}
            </span>
          </div>
          <button
            className="icon-button"
            type="button"
            onClick={() => void refreshHealth()}
            aria-label="Refresh database status"
          >
            ↻
          </button>
        </div>
      </section>

      {!databasesReady && (
        <section className="setup-notice" aria-live="polite">
          <span className="notice-icon" aria-hidden="true">
            !
          </span>
          <div>
            <strong>Connect the databases to load sales records.</strong>
            <p>
              This workspace does not create or start databases automatically.
              Copy <code>.env.example</code> to <code>.env.local</code>, follow
              the setup guide, then start the services and import the CSV.
            </p>
          </div>
        </section>
      )}

      <section className="database-status" aria-label="Database connections">
        <DatabaseBadge name="PostgreSQL" status={health.postgres} />
        <DatabaseBadge name="MongoDB" status={health.mongodb} />
      </section>

      <section className="workspace">
        <div className="toolbar">
          <div>
            <h2>Transactions</h2>
            <p className="section-subtitle">
              Browse and update the sales dataset.
            </p>
          </div>
          <button
            className="button button-secondary"
            type="button"
            onClick={() => void retryReplication()}
            disabled={retrying || !health.postgres.connected}
          >
            <span aria-hidden="true">⟳</span>
            {retrying ? "Retrying…" : "Retry replication"}
          </button>
        </div>

        <div className="search-panel">
          <div className="source-tabs" role="tablist" aria-label="Search database">
            {sourceOptions.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={source === option.id}
                className={source === option.id ? "source-tab is-active" : "source-tab"}
                onClick={() => setSource(option.id)}
              >
                {option.label}
              </button>
            ))}
          </div>
          <label className="search-box">
            <span className="search-icon" aria-hidden="true">
              ⌕
            </span>
            <input
              type="search"
              maxLength={100}
              placeholder="Search ID, customer, product, city, status…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-label="Search transactions"
            />
            {query && (
              <button
                className="clear-search"
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear search"
              >
                ×
              </button>
            )}
          </label>
        </div>

        {(error || notice) && (
          <div
            className={error ? "message message-error" : "message message-success"}
            role={error ? "alert" : "status"}
          >
            <span aria-hidden="true">{error ? "!" : "✓"}</span>
            <p>{error || notice}</p>
            <button
              type="button"
              className="dismiss-message"
              onClick={() => {
                setError("");
                setNotice("");
              }}
              aria-label="Dismiss message"
            >
              ×
            </button>
          </div>
        )}

        <div className="table-heading">
          <p>
            {loading
              ? "Searching…"
              : `${records.length}${truncated ? "+" : ""} record${records.length === 1 ? "" : "s"}`}
            {source === "all" ? " across both databases" : ` in ${source === "postgres" ? "PostgreSQL" : "MongoDB"}`}
          </p>
          <span className="dataset-pill">2022 — 2025</span>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Transaction</th>
                <th scope="col">Customer</th>
                <th scope="col">Product</th>
                <th scope="col">Location</th>
                <th scope="col">Order date</th>
                <th scope="col" className="align-right">
                  Sales
                </th>
                <th scope="col">Stored in</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {records.map((record) => (
                <tr key={record.transaction.transactionId}>
                  <td>
                    <span className="transaction-id">
                      {record.transaction.transactionId}
                    </span>
                    <span className="secondary-cell">{record.transaction.orderId}</span>
                  </td>
                  <td>
                    <span className="primary-cell">
                      {record.transaction.customerName}
                    </span>
                    <span className="secondary-cell">
                      {record.transaction.customerId}
                    </span>
                  </td>
                  <td>
                    <span className="primary-cell">
                      {record.transaction.productName}
                    </span>
                    <span className="secondary-cell">
                      {record.transaction.productCategory}
                    </span>
                  </td>
                  <td>{record.transaction.city || "—"}</td>
                  <td>{record.transaction.orderDate}</td>
                  <td className="align-right amount">
                    {record.transaction.salesAmount.toLocaleString(undefined, {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    })}
                  </td>
                  <td>
                    <div className="store-tags">
                      {record.sources.map((store) => (
                        <span className={`store-tag store-${store}`} key={store}>
                          {store === "postgres" ? "SQL" : "NoSQL"}
                        </span>
                      ))}
                      {record.replicationState === "pending" && (
                        <span className="sync-state" title="Replica versions differ">
                          Syncing
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="action-cell">
                    <button
                      type="button"
                      className="edit-button"
                      onClick={() => startEditing(record)}
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              ))}
              {!loading && records.length === 0 && (
                <tr>
                  <td colSpan={8} className="empty-state">
                    <span className="empty-icon" aria-hidden="true">
                      ◌
                    </span>
                    <strong>{error ? "Records are unavailable" : "No matching transactions"}</strong>
                    <span>
                      {error
                        ? "Check the database setup and connection status above."
                        : "Try a different search term or database."}
                    </span>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {truncated && (
          <p className="limit-note">
            Showing the first 100 matches. Add a search term to narrow results.
          </p>
        )}
      </section>

      <footer className="page-footer">
        <span>Sales Atlas</span>
        <span>PostgreSQL · MongoDB · Versioned outbox replication</span>
      </footer>

      <details className="quick-setup" id="database-setup">
        <summary>Local database setup</summary>
        <ol>
          <li>
            Copy <code>.env.example</code> to <code>.env.local</code> and use
            development-only credentials.
          </li>
          <li>
            From <code>order-management</code>, run{" "}
            <code>docker compose --env-file .env.local up -d</code>.
          </li>
          <li>
            Create the PostgreSQL tables with{" "}
            <code>psql $env:DATABASE_URL -f .\sql\schema.sql</code>, then run{" "}
            <code>npm run db:seed</code> to import the CSV.
          </li>
        </ol>
        <p>
          The full explanation and replication behavior are documented in the
          app README.
        </p>
      </details>

      {editing && editForm && (
        <div
          className="modal-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !saving) {
              closeEditor();
            }
          }}
        >
          <section
            className="edit-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-title"
          >
            <div className="modal-heading">
              <div>
                <p className="eyebrow">EDIT TRANSACTION</p>
                <h2 id="edit-title">{editing.transaction.transactionId}</h2>
              </div>
              <button
                className="icon-button modal-close"
                type="button"
                onClick={closeEditor}
                disabled={saving}
                aria-label="Close editor"
              >
                ×
              </button>
            </div>
            <p className="modal-description">
              Updates are version-checked and replicated to every existing copy.
            </p>
            <form onSubmit={saveTransaction}>
              <div className="form-grid">
                <EditField
                  label="Customer"
                  name="customerName"
                  value={editForm.customerName}
                  onChange={updateFormField}
                />
                <EditField
                  label="City"
                  name="city"
                  value={editForm.city}
                  onChange={updateFormField}
                />
                <EditField
                  label="Product"
                  name="productName"
                  value={editForm.productName}
                  onChange={updateFormField}
                />
                <EditField
                  label="Order status"
                  name="orderStatus"
                  value={editForm.orderStatus}
                  onChange={updateFormField}
                />
                <EditField
                  label="Payment method"
                  name="paymentMethod"
                  value={editForm.paymentMethod}
                  onChange={updateFormField}
                />
                <EditField
                  label="Quantity"
                  name="quantity"
                  value={editForm.quantity}
                  onChange={updateFormField}
                  type="number"
                  min="1"
                  step="1"
                />
                <EditField
                  label="Unit price"
                  name="unitPrice"
                  value={editForm.unitPrice}
                  onChange={updateFormField}
                  type="number"
                  min="0"
                  step="0.01"
                />
                <EditField
                  label="Sales amount"
                  name="salesAmount"
                  value={editForm.salesAmount}
                  onChange={updateFormField}
                  type="number"
                  min="0"
                  step="0.01"
                />
              </div>
              <div className="modal-actions">
                <button
                  className="button button-secondary"
                  type="button"
                  onClick={closeEditor}
                  disabled={saving}
                >
                  Cancel
                </button>
                <button className="button button-primary" type="submit" disabled={saving}>
                  {saving ? "Saving…" : "Save changes"}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </main>
  );

  function updateFormField(name: keyof EditForm, value: string) {
    setEditForm((current) => (current ? { ...current, [name]: value } : current));
  }
}

function DatabaseBadge({
  name,
  status,
}: {
  name: string;
  status: DatabaseStatus;
}) {
  const label = !status.configured
    ? "Not configured"
    : status.connected
      ? "Connected"
      : "Unavailable";

  return (
    <div className="database-badge" title={status.error}>
      <span className={`status-dot ${status.connected ? "dot-connected" : ""}`} />
      <span className="database-name">{name}</span>
      <span className="database-state">{label}</span>
    </div>
  );
}

function EditField({
  label,
  name,
  value,
  onChange,
  type = "text",
  min,
  step,
}: {
  label: string;
  name: keyof EditForm;
  value: string;
  onChange: (name: keyof EditForm, value: string) => void;
  type?: "text" | "number";
  min?: string;
  step?: string;
}) {
  return (
    <label className="form-field">
      <span>{label}</span>
      <input
        type={type}
        name={name}
        value={value}
        min={min}
        step={step}
        required
        onChange={(event) => onChange(name, event.target.value)}
      />
    </label>
  );
}
