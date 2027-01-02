"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { doCredentialSignIn } from "@/app/actions";
import { getAllServiceCategories, getServicesByCategory } from "@/data/homeservices";
import { Eye, EyeOff, Loader2 } from "lucide-react";
import {
  DEFAULT_AUTH_REDIRECT,
  getBookingServiceFromPath,
  getSafeRedirectPath,
  withNextPath,
} from "@/lib/safe-redirect";

export default function AuthForm({ mode = "signin", nextPath = "" }) {
  const router = useRouter();
  const formRef = useRef(null);
  const checkTimerRef = useRef(null);
  const checkAbortRef = useRef(null);
  const [error, setError] = useState("");
  const [fieldError, setFieldError] = useState({ field: "", message: "" });
  const [usernameCheck, setUsernameCheck] = useState({
    state: "idle",
    suggestions: [],
  });
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const [category, setCategory] = useState("");
  const signup = mode !== "signin",
    provider = mode === "provider";
  useEffect(() => {
    return () => {
      if (checkTimerRef.current) clearTimeout(checkTimerRef.current);
      checkAbortRef.current?.abort();
    };
  }, []);
  function cancelUsernameCheck() {
    if (checkTimerRef.current) {
      clearTimeout(checkTimerRef.current);
      checkTimerRef.current = null;
    }
    checkAbortRef.current?.abort();
    checkAbortRef.current = null;
  }
  function scheduleUsernameCheck(rawValue) {
    if (!signup) return;
    cancelUsernameCheck();
    const trimmed = rawValue.trim();
    if (!trimmed) {
      setUsernameCheck({ state: "idle", suggestions: [] });
      return;
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
      setUsernameCheck({ state: "invalid", suggestions: [] });
      return;
    }
    setUsernameCheck({ state: "checking", suggestions: [] });
    checkTimerRef.current = setTimeout(() => {
      const abort = new AbortController();
      checkAbortRef.current = abort;
      fetch("/api/check-username?" + new URLSearchParams({ username: trimmed }), {
        cache: "no-store",
        signal: abort.signal,
      })
        .then(async (res) => {
          if (!res.ok) return null;
          return res.json();
        })
        .then((data) => {
          if (!data || abort.signal.aborted) return;
          if (data.available) {
            setUsernameCheck({ state: "available", suggestions: [] });
            setFieldError((prev) =>
              prev.field === "username" ? { field: "", message: "" } : prev,
            );
          } else {
            const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
            setUsernameCheck({ state: "taken", suggestions });
            setFieldError({
              field: "username",
              message: "That username is already taken. Try a different username.",
            });
          }
        })
        .catch(() => {
          if (!abort.signal.aborted) {
            setUsernameCheck({ state: "idle", suggestions: [] });
          }
        });
    }, 350);
  }
  function applyUsernameSuggestion(candidate) {
    cancelUsernameCheck();
    const usernameInput = formRef.current?.elements.namedItem("username");
    if (usernameInput) {
      usernameInput.value = candidate;
      usernameInput.focus();
    }
    setFieldError((prev) => (prev.field === "username" ? { field: "", message: "" } : prev));
    setError("");
    setUsernameCheck({ state: "available", suggestions: [] });
  }
  const safeNext = getSafeRedirectPath(nextPath, "");
  const bookingService = getBookingServiceFromPath(safeNext);
  const target =
    provider && bookingService ? DEFAULT_AUTH_REDIRECT : safeNext || DEFAULT_AUTH_REDIRECT;
  const targetIsBooking = Boolean(getBookingServiceFromPath(target));
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    cancelUsernameCheck();
    setBusy(true);
    setError("");
    setFieldError({ field: "", message: "" });
    setStatus(signup ? "Creating your account…" : "Signing you in…");
    const form = new FormData(event.currentTarget);
    const credentials = new FormData();
    credentials.set("username", form.get("username") ?? "");
    credentials.set("password", form.get("password") ?? "");
    try {
      if (!signup) {
        const result = await doCredentialSignIn(credentials);
        if (result?.error) throw new Error(result.error.message);
        setStatus(
          targetIsBooking ? "Signed in. Opening your booking page…" : "Signed in. Redirecting…",
        );
        router.push(target);
        router.refresh();
        return;
      }
      const data = Object.fromEntries(form);
      const response = await fetch("/api/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      const result = await response.json();
      if (!response.ok) {
        const failure = new Error(result.message);
        if (result.field) failure.field = result.field;
        if (Array.isArray(result.suggestions)) failure.suggestions = result.suggestions;
        throw failure;
      }
      setStatus("Account created. Signing you in…");
      const signInResult = await doCredentialSignIn(credentials);
      if (signInResult?.error) {
        setStatus("Account created. Taking you to sign in…");
        router.push(withNextPath("/signin?registered=1", safeNext));
        return;
      }
      setStatus(
        targetIsBooking ? "Signed in. Opening your booking page…" : "Signed in. Redirecting…",
      );
      router.push(target);
      router.refresh();
      return;
    } catch (e) {
      setError(e.message || "Unable to submit. Please try again.");
      if (e.field) {
        setFieldError({ field: e.field, message: e.message });
        if (e.field === "username") {
          setUsernameCheck({
            state: "taken",
            suggestions: Array.isArray(e.suggestions) ? e.suggestions : [],
          });
        }
        const targetField = formRef.current?.elements.namedItem(e.field);
        if (targetField && typeof targetField.focus === "function") targetField.focus();
      }
      setStatus("");
      setBusy(false);
    }
  }
  const buttonLabel = !busy
    ? signup
      ? "Sign Up"
      : "Sign In"
    : status.startsWith("Signed in") || status.includes("Taking you to sign in")
      ? "Opening page…"
      : status.startsWith("Account created")
        ? "Signing you in…"
        : signup
          ? "Creating account…"
          : "Signing in…";
  const field = (name, label, type = "text", max = 100, hint = "") => {
    const isUsernameSignup = signup && name === "username";
    const isInvalid =
      fieldError.field === name || (isUsernameSignup && usernameCheck.state === "invalid");
    const hintId = hint ? `signup-hint-${name}` : undefined;
    const errorId = isInvalid ? `signup-error-${name}` : undefined;
    const statusId =
      isUsernameSignup &&
      (usernameCheck.state === "checking" || usernameCheck.state === "available")
        ? "signup-status-username"
        : undefined;
    const describedBy = [errorId, statusId, hintId].filter(Boolean).join(" ") || undefined;
    return (
      <div className="field" key={name}>
        <label htmlFor={`auth-${name}`}>{label}</label>
        <input
          id={`auth-${name}`}
          name={name}
          type={type}
          required
          maxLength={max}
          aria-invalid={isInvalid || undefined}
          aria-describedby={describedBy}
          onChange={(event) => {
            if (fieldError.field === name) setFieldError({ field: "", message: "" });
            if (isUsernameSignup) scheduleUsernameCheck(event.target.value);
          }}
          autoComplete={
            name === "username"
              ? "username"
              : name === "email"
                ? "email"
                : name === "phone"
                  ? "tel"
                  : undefined
          }
        />
        {fieldError.field === name && (
          <span id={errorId} className="field-error" role="alert">
            {fieldError.message}
          </span>
        )}
        {isUsernameSignup && usernameCheck.state === "invalid" && fieldError.field !== name && (
          <span id={errorId} className="field-error" role="alert">
            Use only letters, numbers, _ . - (no spaces).
          </span>
        )}
        {isUsernameSignup && usernameCheck.state === "checking" && (
          <span
            id={statusId}
            className="subtle text-xs font-normal inline-flex items-center gap-1.5"
            role="status"
          >
            <Loader2 className="spinner" size={13} aria-hidden="true" />
            Checking availability…
          </span>
        )}
        {isUsernameSignup && usernameCheck.state === "available" && (
          <span id={statusId} className="field-success" role="status">
            Username is available.
          </span>
        )}
        {isUsernameSignup &&
          usernameCheck.state === "taken" &&
          usernameCheck.suggestions.length > 0 && (
            <div className="username-suggestions" aria-label="Available username suggestions">
              <span className="subtle text-xs font-normal">Try:</span>
              {usernameCheck.suggestions.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  className="suggestion-chip"
                  onClick={() => applyUsernameSuggestion(candidate)}
                >
                  {candidate}
                </button>
              ))}
            </div>
          )}
        {hint && (
          <span id={hintId} className="subtle text-xs font-normal">
            {hint}
          </span>
        )}
      </div>
    );
  };
  return (
    <form ref={formRef} onSubmit={submit} className="space-y-5" aria-busy={busy}>
      {error && (
        <div className="feedback error" role="alert">
          {error}
        </div>
      )}
      <div className={signup ? "form-grid" : "space-y-5"}>
        {field(
          "username",
          "Username",
          "text",
          50,
          signup ? "Must be unique. Letters, numbers, _ . -" : "",
        )}
        {signup && field("email", provider ? "Email Address" : "Email", "email", 254)}
      </div>
      {signup && (
        <div className="field">
          <label htmlFor="signup-phone">Phone Number</label>
          <input
            id="signup-phone"
            name="phone"
            type="tel"
            required
            maxLength={20}
            autoComplete="tel"
            aria-describedby={!provider ? "signup-phone-note" : undefined}
          />
          {!provider && (
            <span id="signup-phone-note" className="subtle text-xs font-normal">
              Shared only with the provider who accepts your booking so they can coordinate your
              visit.
            </span>
          )}
        </div>
      )}
      <label className="field">
        Password
        <div className="relative">
          <input
            name="password"
            aria-label="Password"
            type={show ? "text" : "password"}
            required
            minLength={signup ? 12 : 1}
            maxLength={72}
            autoComplete={signup ? "new-password" : "current-password"}
            style={{ paddingRight: 50 }}
          />
          <button
            className="absolute right-3 top-3 p-1"
            type="button"
            aria-label={show ? "Hide password" : "Show password"}
            onClick={() => setShow((v) => !v)}
          >
            {show ? <EyeOff size={18} /> : <Eye size={18} />}
          </button>
        </div>
        {signup && (
          <span className="subtle text-xs font-normal">
            At least 12 characters. Maximum 72 UTF-8 bytes.
          </span>
        )}
      </label>
      {signup && !provider && (
        <>
          <div className="pt-3">
            <h3>Your visit address</h3>
            <p className="subtle text-xs mt-1">
              Pending requests only show your city to matching providers. Your street address, PIN
              code, and phone number are shared only after a provider accepts.
            </p>
          </div>
          {field("street", "Street Address", "text", 200)}
          <div className="form-grid">
            {field("city", "City")}
            {field("state", "State")}
          </div>
          <label className="field">
            PIN Code (optional)
            <input
              name="pinCode"
              type="text"
              inputMode="numeric"
              maxLength={6}
              pattern="[1-9][0-9]{5}"
              placeholder="e.g. 500001"
              autoComplete="postal-code"
              title="Enter a valid 6-digit Indian PIN code."
            />
          </label>
        </>
      )}
      {provider && (
        <>
          <label className="field">
            Service category
            <select
              id="category"
              name="category"
              required
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              <option value="">Choose a category</option>
              {getAllServiceCategories().map((c) => (
                <option key={c} value={c}>
                  {c.replace(/([a-z])([A-Z])/g, "$1 $2")}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Service Type
            <select key={category} name="service" required defaultValue="">
              <option value="">Choose a service</option>
              {getServicesByCategory(category).map((s) => (
                <option value={s.name} key={s.name}>
                  {s.name.replace(/([a-z])([A-Z])/g, "$1 $2")}
                </option>
              ))}
            </select>
          </label>
          <p className="subtle text-sm">
            Your initial hours are 09:00–17:00 daily, in India Standard Time. Change or close any
            day in Settings after signing in.
          </p>
        </>
      )}
      {status && !error && (
        <div className="feedback info" role="status" aria-live="polite">
          <Loader2 className="spinner accent" size={18} aria-hidden="true" />
          <span>{status}</span>
        </div>
      )}
      <button type="submit" disabled={busy} className="btn w-full justify-center">
        {busy && <Loader2 className="spinner" size={18} aria-hidden="true" />}
        {buttonLabel}
      </button>
      <p className="subtle text-sm text-center">
        {signup ? "Already have an account?" : "New to Fixit?"}{" "}
        <Link className="text-link" href={withNextPath(signup ? "/signin" : "/signup", safeNext)}>
          {signup ? "Sign In" : "Create an account"}
        </Link>
      </p>
    </form>
  );
}
