"use client";
import { useState, useEffect, useMemo, useRef } from "react";
import Link from "next/link";
import { ArrowLeft, MapPin, Clock3, IndianRupee, Loader2 } from "lucide-react";
import DatePicker, { friendlyDate } from "@/components/DatePicker";
import { formatPriceRange } from "@/data/homeservices";
import { withNextPath } from "@/lib/safe-redirect";
export default function Booking({
  service,
  address,
  signedIn = true,
  priceGuide,
  initialToday = "",
  initialMaxDate = "",
  initialOpenDates = null,
  initialNextOpenDate = null,
  initialSlotsByDate = null,
  initialDate = "",
  initialTime = "",
}) {
  const preloadedSlots =
    initialDate && initialSlotsByDate && Array.isArray(initialSlotsByDate[initialDate])
      ? initialSlotsByDate[initialDate]
      : [];
  const [date, setDate] = useState(initialDate),
    [time, setTime] = useState(() =>
      initialTime && preloadedSlots.some((slot) => slot.time === initialTime) ? initialTime : "",
    ),
    [slots, setSlots] = useState(preloadedSlots),
    [openDates, setOpenDates] = useState(initialOpenDates),
    [nextOpenDate, setNextOpenDate] = useState(initialNextOpenDate),
    [datesLoading, setDatesLoading] = useState(initialOpenDates === null),
    [loading, setLoading] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [done, setDone] = useState(false),
    [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const pendingInitialTime = useRef(
    initialTime && preloadedSlots.some((slot) => slot.time === initialTime) ? "" : initialTime,
  );
  const slotCacheRef = useRef(initialSlotsByDate ? { ...initialSlotsByDate } : {});
  const today =
    initialToday ||
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  const maxDate =
    initialMaxDate ||
    new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
      new Date(Date.now() + 180 * 86400000),
    );
  const openDatesSet = useMemo(
    () => (Array.isArray(openDates) ? new Set(openDates) : null),
    [openDates],
  );
  useEffect(() => {
    if (initialOpenDates !== null) return;
    const abort = new AbortController();
    setDatesLoading(true);
    fetch("/api/availability?" + new URLSearchParams({ service, from: today, to: maxDate }), {
      signal: abort.signal,
    })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.message);
        setOpenDates(Array.isArray(d.openDates) ? d.openDates : []);
        setNextOpenDate(d.nextOpenDate || null);
      })
      .catch(() => {
        // Leave date picker usable even if the calendar preflight fails.
      })
      .finally(() => {
        if (!abort.signal.aborted) setDatesLoading(false);
      });
    return () => abort.abort();
  }, [service, today, maxDate, initialOpenDates]);
  useEffect(() => {
    if (!date) {
      setSlots([]);
      setTime("");
      setLoading(false);
      return;
    }
    const abort = new AbortController();
    const cached = Object.hasOwn(slotCacheRef.current, date) ? slotCacheRef.current[date] : null;
    setError("");
    setRequestId(crypto.randomUUID());
    if (cached !== null) {
      // Show preloaded or previously fetched slots immediately, then quietly refresh.
      setSlots(cached);
      setLoading(false);
      if (pendingInitialTime.current) {
        const wanted = pendingInitialTime.current;
        pendingInitialTime.current = "";
        setTime(cached.some((slot) => slot.time === wanted) ? wanted : "");
      } else {
        setTime((current) => (cached.some((slot) => slot.time === current) ? current : ""));
      }
    } else {
      setLoading(true);
      setSlots([]);
      setTime("");
    }
    fetch("/api/availability?" + new URLSearchParams({ service, date }), { signal: abort.signal })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw new Error(d.message);
        slotCacheRef.current[date] = d.slots;
        setSlots(d.slots);
        if (pendingInitialTime.current) {
          const wanted = pendingInitialTime.current;
          pendingInitialTime.current = "";
          if (d.slots.some((slot) => slot.time === wanted)) setTime(wanted);
        } else {
          setTime((current) =>
            current && !d.slots.some((slot) => slot.time === current) ? "" : current,
          );
        }
      })
      .catch((e) => {
        if (e.name !== "AbortError" && cached === null) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [date, service]);
  async function submit(e) {
    e.preventDefault();
    if (!signedIn) return;
    setBusy(true);
    setError("");
    try {
      const r = await fetch("/api/booking", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ service, date, time, requestId }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.message);
      setDone(true);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  const priceRange = formatPriceRange(priceGuide);
  const noProvidersOpen = openDatesSet !== null && openDatesSet.size === 0;
  const returnParams = new URLSearchParams({ service });
  if (date) returnParams.set("date", date);
  if (time) returnParams.set("time", time);
  const returnPath = `/booking?${returnParams.toString()}`;
  const signInHref = withNextPath("/signin", returnPath);
  const signUpHref = withNextPath("/signupCustomer", returnPath);
  return (
    <main className="page-container section-space">
      <Link href={"/homeservices/service/" + service} className="text-link mb-7">
        <ArrowLeft size={17} />
        Service details
      </Link>
      <div className="detail-grid">
        <section>
          <span className="eyebrow">Find a time that fits</span>
          <h1 className="page-title">Book {service.replace(/([a-z])([A-Z])/g, "$1 $2")}.</h1>
          <p className="lead">
            Choose an available one-hour slot. Your request is confirmed when a provider accepts.
          </p>
          <div className="surface">
            {done ? (
              <div>
                <h2>Request received.</h2>
                <p className="feedback success" role="status">
                  Your request is saved. Awaiting provider acceptance.
                </p>
                <p className="subtle">
                  Follow progress and see your provider’s details from your bookings.
                </p>
                <Link className="btn mt-6" href="/profile_cu">
                  View my bookings ↗
                </Link>
              </div>
            ) : (
              <form onSubmit={submit}>
                <DatePicker
                  id="date"
                  value={date}
                  min={today}
                  max={maxDate}
                  openDates={openDatesSet}
                  nextOpenDate={nextOpenDate}
                  datesLoading={datesLoading}
                  onChange={(nextDate) => {
                    pendingInitialTime.current = "";
                    setDate(nextDate);
                  }}
                />
                {noProvidersOpen && !done && (
                  <div className="feedback info feedback-stack mt-4" role="status">
                    <p>
                      No providers currently have open slots for this service. Please check back
                      later or choose another service.
                    </p>
                    <Link className="text-link" href="/homeservices">
                      Browse other services ↗
                    </Link>
                  </div>
                )}
                {loading ? (
                  <p className="loading-block" role="status" aria-live="polite">
                    <span className="loading-status">
                      <Loader2 className="spinner accent" size={18} aria-hidden="true" />
                      <span>Finding available times…</span>
                    </span>
                  </p>
                ) : date ? (
                  <>
                    <h3 className="mt-6">Available times</h3>
                    <div className="slot-grid">
                      {slots.map((s) => (
                        <button
                          key={s.time}
                          type="button"
                          className="slot"
                          aria-pressed={time === s.time}
                          onClick={() => {
                            setTime(s.time);
                            setRequestId(crypto.randomUUID());
                          }}
                        >
                          {s.time}
                        </button>
                      ))}
                    </div>
                    {!slots.length && !error && (
                      <div className="subtle my-6 space-y-2">
                        <p>No open slots on this day. Please choose another date.</p>
                        {nextOpenDate && nextOpenDate !== date && (
                          <button
                            type="button"
                            className="text-link"
                            onClick={() => setDate(nextOpenDate)}
                          >
                            Try next open day ({friendlyDate(nextOpenDate, today)}) ↗
                          </button>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="subtle my-6">Choose a date to see provider availability.</p>
                )}
                {error && (
                  <p className="feedback error" role="alert">
                    {error}
                  </p>
                )}
                {signedIn ? (
                  <button
                    className="btn w-full justify-center mt-4"
                    disabled={!time || busy || loading}
                    type="submit"
                  >
                    {busy && <Loader2 className="spinner" size={18} aria-hidden="true" />}
                    {busy ? "Saving request…" : "Request booking"}
                  </button>
                ) : (
                  <div className="space-y-3 mt-4">
                    <p className="subtle text-sm">
                      {time
                        ? `Selected ${friendlyDate(date, today)} at ${time} IST. Sign in or create an account to confirm this request.`
                        : "Browse open days and times freely. Sign in or create an account when you’re ready to request a visit."}
                    </p>
                    <div className="auth-cta-row">
                      <Link className="btn" href={signInHref}>
                        Sign in
                      </Link>
                      <Link className="btn-secondary" href={signUpHref}>
                        Create account
                      </Link>
                    </div>
                  </div>
                )}
              </form>
            )}
          </div>
        </section>
        <aside className="surface">
          <h3>Your visit</h3>
          <div className="feature-list">
            {priceRange && (
              <p className="flex gap-3">
                <IndianRupee size={20} className="shrink-0" />
                <span>
                  <strong>{priceRange}</strong> · {priceGuide.unit} (guide)
                </span>
              </p>
            )}
            <p className="flex gap-3">
              <MapPin size={20} className="shrink-0" />
              {signedIn ? address : "Add your visit address when you sign up or sign in."}
            </p>
            <p className="flex gap-3">
              <Clock3 size={20} />
              60 minutes · Asia/Kolkata
            </p>
          </div>
          {signedIn ? (
            <Link className="text-link" href="/settings">
              Update your address ↗
            </Link>
          ) : (
            <Link className="text-link" href={signInHref}>
              Sign in to continue ↗
            </Link>
          )}
          <p className="subtle text-sm mt-6">
            Times shown are available now and may change before a provider accepts. No payment is
            collected in this demo.
          </p>
          <p className="subtle text-sm mt-4">
            Providers register themselves without background, ID, or license checks in this demo.
            Once a provider accepts your request, you’ll see their username, phone number, and email
            address on your{" "}
            <Link className="text-link" href="/profile_cu">
              Dashboard
            </Link>
            . Pending requests only show matching providers the service, date, time, and city.
          </p>
          <p className="subtle text-sm mt-3">
            <strong>How to stay safe:</strong> Confirm the provider’s details and price by phone
            after acceptance, have someone you trust home during the visit if you prefer, and cancel
            from your Dashboard (at least 2 hours before start) if anything feels off.
          </p>
        </aside>
      </div>
    </main>
  );
}
