"use client";
import { useState, useEffect, useCallback } from "react";
import { Landmark, ExternalLink, RefreshCw, Check, AlertTriangle } from "lucide-react";

// Where this property's city tax is paid out: the owner's own Stripe account
// (Stripe Connect) or, when none is connected, host24's platform account.
interface Status {
  stripeConfigured: boolean;
  accountId: string | null;
  type: string | null;
  chargesEnabled: boolean;
  state: "not_connected" | "onboarding_incomplete" | "ready";
}

const COUNTRIES = [
  ["SK", "Slovakia"],
  ["CZ", "Czechia"],
  ["RO", "Romania"],
  ["HU", "Hungary"],
  ["AT", "Austria"],
  ["PL", "Poland"],
  ["DE", "Germany"],
] as const;

export default function PayoutAccountPanel({ propertyId }: { propertyId: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [type, setType] = useState<"standard" | "express">("standard");
  const [country, setCountry] = useState("SK");
  const [busy, setBusy] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const post = useCallback(
    async (payload: Record<string, unknown>) => {
      const res = await fetch(`/api/properties/${propertyId}/payout-account`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || "Something went wrong");
      return data;
    },
    [propertyId]
  );

  const load = useCallback(async () => {
    const res = await fetch(`/api/properties/${propertyId}/payout-account`);
    if (res.ok) {
      const s: Status = await res.json();
      setStatus(s);
      if (s.type === "express" || s.type === "standard") setType(s.type);
    }
  }, [propertyId]);

  useEffect(() => {
    // Coming back from Stripe's onboarding: ask Stripe whether the account is
    // ready, then show the result.
    const returning = new URLSearchParams(window.location.search).get("payout");
    if (returning) {
      post({ action: "refresh" })
        .then((s: Status) => setStatus((prev) => ({ ...(prev as Status), ...s })))
        .catch(() => {})
        .finally(load);
    } else {
      load();
    }
  }, [load, post]);

  async function startOnboarding() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await post({ action: "start", type, country });
      window.location.href = url;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't open Stripe");
      setBusy(false);
    }
  }

  async function refresh() {
    setBusy(true);
    setError(null);
    try {
      await post({ action: "refresh" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't check with Stripe");
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!confirmDisconnect) {
      setConfirmDisconnect(true);
      return;
    }
    setConfirmDisconnect(false);
    setBusy(true);
    setError(null);
    try {
      await post({ action: "disconnect" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't disconnect");
    } finally {
      setBusy(false);
    }
  }

  if (!status) return null;
  const typeLabel = status.type === "express" ? "Express" : "Standard";

  return (
    <div className="mb-4 pb-4 border-b border-slate-100">
      <div className="flex items-center gap-1.5 text-sm font-medium text-slate-700 mb-2">
        <Landmark className="w-4 h-4 text-slate-400" />
        Payout account for city tax
      </div>

      {status.state === "ready" && (
        <div className="text-xs px-3 py-2 rounded-lg border bg-emerald-50 border-emerald-200 text-emerald-800 mb-2 flex items-start gap-1.5">
          <Check className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          <span>
            City tax for this property is paid into the owner&apos;s own Stripe account ({typeLabel}, {status.accountId}) and paid out to their bank account.
          </span>
        </div>
      )}
      {status.state === "onboarding_incomplete" && (
        <div className="text-xs px-3 py-2 rounded-lg border bg-amber-50 border-amber-200 text-amber-800 mb-2 flex items-start gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" />
          <span>
            The owner&apos;s Stripe account ({typeLabel}) isn&apos;t finished yet - until it is, city tax keeps going to your own Stripe account.
          </span>
        </div>
      )}
      {status.state === "not_connected" && (
        <p className="text-xs text-slate-500 mb-2">
          Not connected - city tax for this property is paid into your own Stripe account. Connect the owner&apos;s account to pay it straight to their bank account.
        </p>
      )}

      {status.state === "not_connected" && (
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-slate-500">
            Account type
            <select
              id={`payout-type-${propertyId}`}
              value={type}
              onChange={(e) => setType(e.target.value as "standard" | "express")}
              className="block mt-1 border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm"
            >
              <option value="standard">Standard - owner runs their own Stripe, no platform fee</option>
              <option value="express">Express - owner fills one form, ≈€2/month per account</option>
            </select>
          </label>
          <label className="text-xs text-slate-500">
            Owner&apos;s country
            <select
              id={`payout-country-${propertyId}`}
              value={country}
              onChange={(e) => setCountry(e.target.value)}
              className="block mt-1 border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm"
            >
              {COUNTRIES.map(([code, name]) => (
                <option key={code} value={code}>{name}</option>
              ))}
            </select>
          </label>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 mt-2">
        {status.state !== "ready" && (
          <button
            onClick={startOnboarding}
            disabled={busy || !status.stripeConfigured}
            className="flex items-center gap-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg transition"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            {status.state === "onboarding_incomplete" ? "Continue owner's Stripe setup" : "Connect owner's payout account"}
          </button>
        )}
        {status.accountId && (
          <button
            onClick={refresh}
            disabled={busy}
            className="flex items-center gap-1.5 text-xs font-medium border border-slate-200 text-slate-600 hover:text-indigo-600 px-3 py-1.5 rounded-lg transition disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? "animate-spin" : ""}`} />
            Check status
          </button>
        )}
        {status.accountId && (
          <button
            onClick={disconnect}
            disabled={busy}
            className={`text-xs font-medium px-3 py-1.5 rounded-lg border transition disabled:opacity-50 ${
              confirmDisconnect ? "bg-rose-600 border-rose-600 text-white" : "border-slate-200 text-slate-500 hover:text-rose-600"
            }`}
          >
            {confirmDisconnect ? "Confirm: stop using this account" : "Disconnect"}
          </button>
        )}
      </div>
      {!status.stripeConfigured && <p className="mt-1.5 text-xs text-slate-400">Stripe isn&apos;t set up yet (STRIPE_SECRET_KEY in Railway).</p>}
      {error && <p className="mt-1.5 text-xs text-red-600">{error}</p>}
    </div>
  );
}
