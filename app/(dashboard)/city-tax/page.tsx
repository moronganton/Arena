"use client";
import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import { Landmark, Check, Clock, X, AlertTriangle, Info, Settings2, Send, Copy, LogOut, BedDouble, CalendarClock } from "lucide-react";

// City tax follow-up. Nobody is on site to stop a guest leaving without
// paying, so this page is built around catching them in time: guests who
// leave today or tomorrow come first, each with whether they've already been
// sent the payment link, and a one-tap reminder.

interface Charge {
  id: string;
  amountCents: number;
  currency: string;
  nights: number;
  guests: number;
  status: string;
  paidAt: string | null;
  createdAt: string;
  stripeSessionId: string | null;
  reservation: { id: string; checkIn: string; checkOut: string; guest: { name: string }; property: { name: string } };
}

interface Stay {
  reservationId: string;
  guest: string;
  property: string;
  checkIn: string;
  checkOut: string;
  daysUntilCheckout: number;
  amountCents: number;
  currency: string;
  description: string;
  bucket: "leavingSoon" | "inHouse" | "upcoming" | "leftUnpaid";
  paid: boolean;
  openedPaymentPage: boolean;
  remindersSent: number;
  lastReminderAt: string | null;
  paymentUrl: string;
}

interface Overview {
  trackFrom: string | null;
  currency: string;
  leavingSoon: Stay[];
  inHouse: Stay[];
  upcoming: Stay[];
  leftUnpaid: Stay[];
  totals: {
    leavingSoonCents: number;
    inHouseCents: number;
    inHouseCount: number;
    leftUnpaidCents: number;
    collectedThisMonthCents: number;
    paymentRate: number | null;
    finishedStays: number;
  };
}

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(cents / 100);
}

function day(d: string): string {
  return new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function ago(iso: string): string {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (mins < 60) return `${Math.max(1, mins)} min ago`;
  const h = Math.round(mins / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

function leaveBadge(s: Stay): { text: string; cls: string } {
  if (s.bucket === "leftUnpaid") return { text: `Left ${day(s.checkOut)}`, cls: "bg-slate-200 text-slate-700" };
  if (s.bucket === "upcoming") return { text: `Arrives ${day(s.checkIn)}`, cls: "bg-slate-100 text-slate-600" };
  if (s.daysUntilCheckout <= 0) return { text: "Leaves today", cls: "bg-rose-600 text-white" };
  if (s.daysUntilCheckout === 1) return { text: "Leaves tomorrow", cls: "bg-rose-100 text-rose-700" };
  return { text: `Leaves in ${s.daysUntilCheckout} days`, cls: "bg-amber-100 text-amber-800" };
}

const STATUS_STYLE: Record<string, { label: string; cls: string; icon: typeof Check }> = {
  PAID: { label: "Paid", cls: "bg-emerald-100 text-emerald-700", icon: Check },
  PENDING: { label: "Page opened", cls: "bg-amber-100 text-amber-700", icon: Clock },
  CANCELED: { label: "Canceled", cls: "bg-slate-100 text-slate-500", icon: X },
  FAILED: { label: "Needs attention", cls: "bg-rose-100 text-rose-700", icon: AlertTriangle },
  SKIPPED: { label: "Check Channex charges", cls: "bg-blue-100 text-blue-700", icon: Info },
};

export default function CityTaxPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [charges, setCharges] = useState<Charge[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [armed, setArmed] = useState<string | null>(null); // `${action}:${reservationId}` awaiting confirm
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [trackFromInput, setTrackFromInput] = useState("");
  const [showPaid, setShowPaid] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await fetch("/api/city-tax").then((r) => r.json());
      setOverview(d.overview ?? null);
      setCharges(d.charges ?? []);
      setTrackFromInput(d.overview?.trackFrom ?? "");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function post(payload: Record<string, unknown>) {
    const res = await fetch("/api/city-tax", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || "Something went wrong");
    return data;
  }

  // Two taps for anything that messages a guest or changes a payment.
  async function act(action: "sendReminder" | "markPaid", s: Stay) {
    const key = `${action}:${s.reservationId}`;
    if (armed !== key) {
      setArmed(key);
      return;
    }
    setArmed(null);
    setBusy(key);
    setNotice(null);
    try {
      const data = await post({ reservationId: s.reservationId, action });
      setNotice(
        action === "sendReminder"
          ? {
              ok: data.channelDelivered !== false,
              text: data.channelDelivered === false
                ? `Reminder saved for ${s.guest}, but the booking channel didn't confirm delivery - check Messages.`
                : `Reminder sent to ${s.guest}.`,
            }
          : { ok: true, text: `${s.guest} marked as paid.` }
      );
      await load();
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "Something went wrong" });
    } finally {
      setBusy(null);
    }
  }

  function copy(s: Stay) {
    navigator.clipboard
      .writeText(s.paymentUrl)
      .then(() => {
        setCopied(s.reservationId);
        setTimeout(() => setCopied(null), 2000);
      })
      .catch(() => setNotice({ ok: false, text: `Couldn't copy - the link is: ${s.paymentUrl}` }));
  }

  async function saveTrackFrom(value: string | null) {
    try {
      await post({ action: "setTrackFrom", date: value });
      setNotice({ ok: true, text: value ? `Counting stays that end on or after ${day(value)}.` : "Counting stays from the last 6 months." });
      await load();
    } catch (err) {
      setNotice({ ok: false, text: err instanceof Error ? err.message : "Could not save the date" });
    }
  }

  const cur = overview?.currency ?? "EUR";
  const t = overview?.totals;

  const row = (s: Stay, opts: { remind: boolean; markPaid: boolean }) => {
    const badge = leaveBadge(s);
    const neverReminded = s.remindersSent === 0;
    const urgent = s.bucket === "leavingSoon" && neverReminded;
    return (
      <div key={s.reservationId} className={`flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 ${urgent ? "bg-rose-50/60" : ""}`}>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link href={`/reservations/${s.reservationId}`} className="text-sm font-semibold text-slate-900 hover:text-indigo-600 truncate">
              {s.guest}
            </Link>
            <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${badge.cls}`}>{badge.text}</span>
          </div>
          <p className="text-xs text-slate-500 truncate">
            {s.property} &middot; {day(s.checkIn)} – {day(s.checkOut)}
          </p>
          <p className={`text-xs mt-0.5 ${neverReminded ? (s.bucket === "upcoming" ? "text-slate-400" : "text-rose-600 font-medium") : "text-slate-500"}`}>
            {s.paid
              ? "Paid early"
              : neverReminded
                ? "Payment link not sent yet"
                : `Link sent ${s.remindersSent === 1 ? "once" : `${s.remindersSent}×`}, last ${ago(s.lastReminderAt!)}`}
            {!s.paid && s.openedPaymentPage && " · opened the payment page, didn't pay"}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <span className="text-sm font-bold text-slate-900 mr-1" title={s.description}>{money(s.amountCents, s.currency)}</span>
          {opts.remind && (
            <button
              onClick={() => act("sendReminder", s)}
              disabled={busy !== null}
              className={`flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${
                armed === `sendReminder:${s.reservationId}` ? "bg-indigo-600 border-indigo-600 text-white" : "border-indigo-200 text-indigo-700 hover:bg-indigo-50"
              }`}
            >
              <Send className="w-3.5 h-3.5" />
              {busy === `sendReminder:${s.reservationId}` ? "Sending…" : armed === `sendReminder:${s.reservationId}` ? "Confirm send" : "Send reminder"}
            </button>
          )}
          <button
            onClick={() => copy(s)}
            className="flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-slate-200 text-slate-600 hover:border-indigo-200 hover:text-indigo-600 transition"
            title="Copy the guest's payment link"
          >
            {copied === s.reservationId ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
            {copied === s.reservationId ? "Copied" : "Link"}
          </button>
          {opts.markPaid && (
            <button
              onClick={() => act("markPaid", s)}
              disabled={busy !== null}
              className={`text-xs font-medium px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${
                armed === `markPaid:${s.reservationId}` ? "bg-emerald-600 border-emerald-600 text-white" : "border-slate-200 text-slate-600 hover:border-emerald-200 hover:text-emerald-700"
              }`}
            >
              {armed === `markPaid:${s.reservationId}` ? "Confirm paid" : "Mark paid"}
            </button>
          )}
        </div>
      </div>
    );
  };

  const section = (
    title: string,
    icon: React.ReactNode,
    stays: Stay[],
    tone: string,
    empty: string,
    opts: { remind: boolean; markPaid: boolean },
    hint?: string
  ) => (
    <div className={`bg-white rounded-2xl border ${tone} overflow-hidden mb-5`}>
      <div className="px-5 pt-4 pb-2 flex items-center gap-2">
        {icon}
        <p className="text-sm font-semibold text-slate-900">{title}</p>
        <span className="text-xs text-slate-400">{stays.length}</span>
      </div>
      {hint && <p className="px-5 -mt-1 pb-2 text-xs text-slate-500">{hint}</p>}
      {stays.length === 0 ? (
        <p className="px-5 pb-4 text-sm text-slate-400">{empty}</p>
      ) : (
        <div className="divide-y divide-slate-100">{stays.map((s) => row(s, opts))}</div>
      )}
    </div>
  );

  const paidCharges = charges.filter((c) => c.status === "PAID");

  return (
    <div className="p-4 md:p-8 max-w-5xl mx-auto">
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Landmark className="w-6 h-6 text-slate-400" />
            City tax
          </h1>
          <p className="text-slate-500 text-sm mt-0.5">Who still has to pay, who leaves soon, and what&apos;s been collected.</p>
        </div>
        <Link
          href="/properties"
          className="flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-indigo-600 border border-slate-200 hover:border-indigo-200 px-3 py-2 rounded-xl transition shrink-0"
        >
          <Settings2 className="w-3.5 h-3.5" />
          Property settings
        </Link>
      </div>

      {notice && (
        <div className={`mb-4 text-sm px-4 py-2.5 rounded-xl border ${notice.ok ? "bg-emerald-50 border-emerald-200 text-emerald-800" : "bg-rose-50 border-rose-200 text-rose-800"}`}>
          {notice.text}
        </div>
      )}

      {loading || !overview || !t ? (
        <p className="text-sm text-slate-400">Loading&hellip;</p>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
            <div className={`rounded-2xl border p-4 ${overview.leavingSoon.length ? "bg-rose-600 border-rose-600 text-white" : "bg-white border-slate-100"}`}>
              <p className={`text-xs ${overview.leavingSoon.length ? "text-rose-100" : "text-slate-500"}`}>Leaving today/tomorrow, unpaid</p>
              <p className="text-2xl font-bold mt-1">{overview.leavingSoon.length}</p>
              <p className={`text-xs ${overview.leavingSoon.length ? "text-rose-100" : "text-slate-400"}`}>{money(t.leavingSoonCents, cur)}</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-100 p-4">
              <p className="text-xs text-slate-500">Staying now, unpaid</p>
              <p className="text-2xl font-bold text-amber-600 mt-1">{t.inHouseCount}</p>
              <p className="text-xs text-slate-400">{money(t.inHouseCents, cur)}</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-100 p-4">
              <p className="text-xs text-slate-500">Left without paying</p>
              <p className="text-2xl font-bold text-slate-800 mt-1">{overview.leftUnpaid.length}</p>
              <p className="text-xs text-slate-400">{money(t.leftUnpaidCents, cur)} uncollected</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-100 p-4">
              <p className="text-xs text-slate-500">Collected this month</p>
              <p className="text-2xl font-bold text-emerald-600 mt-1">{money(t.collectedThisMonthCents, cur)}</p>
              <p className="text-xs text-slate-400">
                {t.paymentRate === null ? "No finished stays yet" : `${t.paymentRate}% of ${t.finishedStays} finished stays paid`}
              </p>
            </div>
          </div>

          {section(
            "Act now - leaving today or tomorrow",
            <LogOut className="w-4 h-4 text-rose-500" />,
            overview.leavingSoon,
            "border-rose-200",
            "Nobody leaving today or tomorrow owes city tax.",
            { remind: true, markPaid: true },
            "Last chance while they're still in the apartment. Red rows have not been sent the payment link at all."
          )}

          {section(
            "Staying now, not paid",
            <BedDouble className="w-4 h-4 text-amber-500" />,
            overview.inHouse,
            "border-amber-200",
            "Every current guest has paid.",
            { remind: true, markPaid: true }
          )}

          {section(
            "Left without paying",
            <AlertTriangle className="w-4 h-4 text-slate-500" />,
            overview.leftUnpaid,
            "border-slate-200",
            "No unpaid stays after checkout.",
            { remind: true, markPaid: true },
            "Some guests still pay after a reminder. Mark paid if they paid you another way."
          )}

          {section(
            "Arriving in the next 7 days",
            <CalendarClock className="w-4 h-4 text-slate-400" />,
            overview.upcoming,
            "border-slate-100",
            "No arrivals with city tax in the next 7 days.",
            { remind: false, markPaid: false },
            "For information. Their check-in message carries the payment link."
          )}

          <div className="bg-white rounded-2xl border border-slate-100 overflow-hidden mb-5">
            <button onClick={() => setShowPaid((v) => !v)} className="w-full px-5 py-4 flex items-center justify-between text-left">
              <span className="text-sm font-semibold text-slate-900">Payments received &middot; {paidCharges.length}</span>
              <span className="text-xs text-indigo-600">{showPaid ? "Hide" : "Show"}</span>
            </button>
            {showPaid && (
              <div className="divide-y divide-slate-50 border-t border-slate-100">
                {charges.length === 0 && <p className="px-5 py-4 text-sm text-slate-400">No payments yet.</p>}
                {charges.map((c) => {
                  const st = STATUS_STYLE[c.status] ?? STATUS_STYLE.PENDING;
                  const Icon = st.icon;
                  return (
                    <Link
                      key={c.id}
                      href={`/reservations/${c.reservation.id}`}
                      className="flex items-center justify-between gap-4 px-5 py-3 hover:bg-slate-50 transition-colors"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium text-slate-900 truncate">{c.reservation.guest.name}</p>
                        <p className="text-xs text-slate-500 truncate">
                          {c.reservation.property.name} &middot; {c.paidAt ? `paid ${new Date(c.paidAt).toLocaleDateString("en-GB")}` : `created ${new Date(c.createdAt).toLocaleDateString("en-GB")}`}
                          {c.status === "PAID" && (c.stripeSessionId ? " · by card" : " · marked by hand")}
                        </p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0">
                        <span className="text-sm font-semibold text-slate-900">{money(c.amountCents, c.currency)}</span>
                        <span className={`flex items-center gap-1 text-xs font-medium px-2 py-1 rounded-full ${st.cls}`}>
                          <Icon className="w-3 h-3" />
                          {st.label}
                        </span>
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-100 p-4 flex flex-wrap items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-slate-900">Count stays from</p>
              <p className="text-xs text-slate-500">
                Stays that ended before this date are left out - e.g. guests from before you started sending payment links.
                {overview.trackFrom ? "" : " Not set: the last 6 months are counted."}
              </p>
            </div>
            <input
              id="city-tax-track-from"
              type="date"
              value={trackFromInput}
              onChange={(e) => setTrackFromInput(e.target.value)}
              className="border border-slate-200 rounded-lg px-2.5 py-1.5 text-sm"
            />
            <button
              onClick={() => saveTrackFrom(trackFromInput || null)}
              className="text-xs font-medium bg-slate-800 hover:bg-slate-900 text-white px-3 py-2 rounded-lg transition"
            >
              Save
            </button>
            {overview.trackFrom && (
              <button onClick={() => saveTrackFrom(null)} className="text-xs text-slate-500 hover:text-rose-600">
                Clear
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}
