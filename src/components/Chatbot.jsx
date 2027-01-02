"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { History, MessageCircle, Plus, Send, Shield, Square, Trash2, X } from "lucide-react";

const DEFAULT_SUGGESTIONS = [
  "My AC is not cooling properly.",
  "Show cleaning services under ₹1,000.",
  "How does a booking become confirmed?",
];

function getSuggestionsForPath(pathname) {
  if (pathname?.startsWith("/homeservices/service/")) {
    const raw = decodeURIComponent(pathname.split("/").pop() || "");
    const label = raw.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
    return [
      `Does one hour cover a big ${label} job?`,
      `What is the price guide for ${label}?`,
      "How are providers checked and when do I see their details?",
    ];
  }
  if (pathname?.startsWith("/booking")) {
    return [
      "How late can I cancel after a provider accepts?",
      "Who sees my phone number and address?",
      "When will I know if my booking is confirmed?",
    ];
  }
  return DEFAULT_SUGGESTIONS;
}

function formatCountdown(seconds) {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`;
  return `${Math.ceil(seconds / 3600)}h`;
}

function isSafeClientHref(href) {
  if (typeof href !== "string") return false;
  const trimmed = href.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) return false;
  return /^\/(?:$|homeservices(?:\/service\/[A-Za-z0-9_%-]+)?|booking(?:\?service=[A-Za-z0-9_%-]+)?|profile_cu|settings|signin|signup|signupCustomer|signupEmployee|aboutus)$/.test(
    trimmed,
  );
}

// Zero-dependency, XSS-safe Markdown subset (bold, bullet/ordered lists, paragraphs).
// Never uses dangerouslySetInnerHTML or renders arbitrary HTML/URLs.
function renderInlineBold(text, keyPrefix) {
  const parts = String(text || "").split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, idx) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      <strong key={`${keyPrefix}-b-${idx}`}>{part.slice(2, -2)}</strong>
    ) : (
      part
    ),
  );
}

function FormattedMessage({ text }) {
  const lines = String(text || "").split(/\r?\n/);
  const blocks = [];
  let listType = null;
  let listItems = [];
  const flushList = () => {
    if (!listItems.length) return;
    const Tag = listType === "ol" ? "ol" : "ul";
    blocks.push(
      <Tag className="chat-md-list" key={`list-${blocks.length}`}>
        {listItems.map((item, idx) => (
          <li key={idx}>{renderInlineBold(item, `li-${blocks.length}-${idx}`)}</li>
        ))}
      </Tag>,
    );
    listItems = [];
    listType = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const ulMatch = /^[-*•]\s+(.+)$/.exec(line);
    if (ulMatch) {
      if (listType !== "ul") {
        flushList();
        listType = "ul";
      }
      listItems.push(ulMatch[1]);
      continue;
    }
    const olMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      if (listType !== "ol") {
        flushList();
        listType = "ol";
      }
      listItems.push(olMatch[1]);
      continue;
    }
    flushList();
    blocks.push(<p key={`p-${blocks.length}`}>{renderInlineBold(line, `p-${blocks.length}`)}</p>);
  }
  flushList();
  return <>{blocks}</>;
}

function EvidenceCards({ items, onNavigate }) {
  if (!Array.isArray(items) || !items.length) return null;
  return items.map(({ type, data }, index) => {
    if (!data) return null;
    if (data.error) {
      return (
        <p className="chat-evidence" key={index}>
          {data.error}
        </p>
      );
    }
    if (type === "service_card") {
      return (
        <div className="chat-card" key={index}>
          <div className="chat-card-head">
            <strong>{data.title || data.service}</strong>
            {data.priceRange && <span className="chat-price-pill">{data.priceRange}</span>}
          </div>
          {data.budgetFit === "within_budget" && (
            <span className="chat-budget-tag within">Range within budget</span>
          )}
          {data.budgetFit === "potentially_within_budget" && (
            <span className="chat-budget-tag partial">May exceed budget</span>
          )}
          {data.description && <p className="chat-card-desc">{data.description}</p>}
          <div className="chat-card-links">
            {isSafeClientHref(data.href) && (
              <Link href={data.href} onClick={onNavigate}>
                View details
              </Link>
            )}
            {isSafeClientHref(data.bookingHref) && (
              <Link href={data.bookingHref} onClick={onNavigate}>
                See open times
              </Link>
            )}
          </div>
        </div>
      );
    }
    if (type === "availability_card") {
      return (
        <div className="chat-evidence" key={index}>
          <strong>Live availability snapshot</strong>
          <p>
            {data.service}
            {data.date ? ` · ${data.date}` : ""} · Asia/Kolkata
          </p>
          <p>
            {data.slots?.length
              ? data.slots.map((slot) => `${slot.time} (${slot.providers} open)`).join(", ")
              : data.nextOpenDate
                ? `Next open date: ${data.nextOpenDate}`
                : "No open slots found in the checked window."}
          </p>
          <small>Snapshot only — not reserved. Confirm on the booking page.</small>
        </div>
      );
    }
    if (type === "booking_card") {
      return (
        <div className="chat-evidence" key={index}>
          <strong>Your booking snapshot</strong>
          {data.bookings?.length ? (
            <ul>
              {data.bookings.map((booking, i) => (
                <li key={i}>
                  {booking.service} · {String(booking.date).slice(0, 10)} {booking.time} ·{" "}
                  {booking.status}
                </li>
              ))}
            </ul>
          ) : (
            <p>No bookings returned for your account.</p>
          )}
          <p>
            {data.hasMore ? "Showing latest 20. " : ""}
            <Link href="/profile_cu" onClick={onNavigate}>
              Open Dashboard
            </Link>
          </p>
        </div>
      );
    }
    return null;
  });
}

function SourceList({ sources, onNavigate }) {
  if (!Array.isArray(sources) || !sources.length) return null;
  return (
    <div className="chat-sources" aria-label="Sources">
      <span>Sources:</span>
      {sources.slice(0, 3).map((src, index) =>
        isSafeClientHref(src.href) ? (
          <Link key={`${src.sourceId}-${index}`} href={src.href} onClick={onNavigate}>
            {src.title}
          </Link>
        ) : (
          <span key={`${src.sourceId}-${index}`}>{src.title}</span>
        ),
      )}
    </div>
  );
}

export default function Chatbot({ signedIn = false, role = "guest" }) {
  const pathname = usePathname();
  const dialog = useRef(null);
  const launcher = useRef(null);
  const input = useRef(null);
  const log = useRef(null);
  const active = useRef(null);

  const [sessionState, setSessionState] = useState({ signedIn, role });
  const effectiveSignedIn = sessionState.signedIn;
  const effectiveRole = sessionState.role;
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState("chat");
  const [available, setAvailable] = useState(null);
  const [serverMode, setServerMode] = useState("checking");
  const [limitInfo, setLimitInfo] = useState(null);
  const [now, setNow] = useState(() => Date.now());

  const [conversationId, setConversationId] = useState(null);
  const [conversations, setConversations] = useState([]);
  const [messages, setMessages] = useState([]);
  const [streamingText, setStreamingText] = useState("");
  const [statusLabel, setStatusLabel] = useState("");
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState("");
  const [failed, setFailed] = useState("");
  const [error, setError] = useState("");

  const [shareBookings, setShareBookings] = useState(false);
  const [persistentMemory, setPersistentMemory] = useState(false);
  const [preferredLanguage, setPreferredLanguage] = useState("auto");
  const [memories, setMemories] = useState([]);
  const [memoryNotice, setMemoryNotice] = useState("");

  const suggestions = useMemo(() => getSuggestionsForPath(pathname), [pathname]);
  const isServicePage = pathname?.startsWith("/homeservices/service/");
  const isLimited =
    Boolean(limitInfo) && (serverMode === "limit_reached" || serverMode === "degraded");
  const retryIn = isLimited ? Math.max(0, Math.ceil((limitInfo.retryAt - now) / 1000)) : 0;
  const isDailyLimit = isLimited && limitInfo.reason === "daily_limit";
  const isBusyLimit = isLimited && limitInfo.reason === "busy";
  const canRetry = Boolean(failed) && !pending && (!isLimited || retryIn === 0);

  const checkAvailability = useCallback((signal) => {
    return fetch("/api/chat", { cache: "no-store", signal })
      .then((response) => (response.ok ? response.json() : Promise.reject()))
      .then((data) => {
        if (data.session && typeof data.session.signedIn === "boolean") {
          setSessionState({
            signedIn: data.session.signedIn,
            role: data.session.role || "guest",
          });
        }
        if (data.available) {
          setAvailable(true);
          setServerMode("ai");
          setLimitInfo(null);
        } else if (data.mode === "limit_reached" || data.mode === "degraded") {
          const seconds = Math.max(1, Number(data.retryAfter) || 60);
          setAvailable(false);
          setServerMode(data.mode);
          setNow(Date.now());
          setLimitInfo({
            reason: data.reason || "minute_limit",
            message:
              data.message ||
              "The AI assistant has temporarily reached its free usage limit. Please try again later.",
            retryAt: Date.now() + seconds * 1000,
          });
        } else {
          setAvailable(false);
          setServerMode("unavailable");
          setLimitInfo(null);
        }
      })
      .catch(() => {
        if (!signal?.aborted) {
          setAvailable(false);
          setServerMode("unavailable");
          setLimitInfo(null);
        }
      });
  }, []);

  const loadConversations = useCallback(async () => {
    if (!effectiveSignedIn) return;
    try {
      const res = await fetch("/api/ai/conversations", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setConversations(Array.isArray(data.conversations) ? data.conversations : []);
    } catch {
      // Non-blocking UI enhancement.
    }
  }, [effectiveSignedIn]);

  const loadMemory = useCallback(async () => {
    if (!effectiveSignedIn) return;
    try {
      const res = await fetch("/api/ai/memory", { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setPersistentMemory(Boolean(data.consent?.persistentMemoryEnabled));
      setShareBookings(Boolean(data.consent?.bookingSharingEnabled));
      setPreferredLanguage(data.consent?.preferredLanguage || "auto");
      setMemories(Array.isArray(data.memories) ? data.memories : []);
    } catch {
      // Non-blocking.
    }
  }, [effectiveSignedIn]);

  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    input.current?.focus();
    const controller = new AbortController();
    checkAvailability(controller.signal);
    if (effectiveSignedIn) {
      loadConversations();
      loadMemory();
    }
    return () => controller.abort();
  }, [open, effectiveSignedIn, checkAvailability, loadConversations, loadMemory]);

  useEffect(() => {
    if (!open || !isLimited || retryIn <= 0 || retryIn > 3600) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, isLimited, retryIn]);

  useEffect(() => {
    if (!open || !isLimited || retryIn > 0) return;
    const controller = new AbortController();
    checkAvailability(controller.signal);
    return () => controller.abort();
  }, [open, isLimited, retryIn, checkAvailability]);

  useEffect(() => {
    log.current?.scrollTo(0, log.current.scrollHeight);
  }, [messages, pending, streamingText, statusLabel, error, limitInfo]);

  useEffect(() => () => active.current?.abort(), []);

  function stopGeneration() {
    if (active.current) {
      active.current.abort();
      active.current = null;
      setFailed(pending || failed);
      setPending("");
      setStreamingText("");
      setStatusLabel("");
      input.current?.focus();
    }
  }

  function newConversation(switchToChat = true) {
    active.current?.abort();
    active.current = null;
    setConversationId(null);
    setMessages([]);
    setStreamingText("");
    setStatusLabel("");
    setPending("");
    setDraft("");
    setFailed("");
    setError("");
    if (switchToChat !== false) setTab("chat");
  }

  function close() {
    dialog.current?.close();
    setOpen(false);
    launcher.current?.focus();
  }

  async function openHistoryItem(id) {
    try {
      const res = await fetch(`/api/ai/conversations/${id}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setConversationId(data.conversation.id);
      setMessages(
        (data.messages || []).map((m) => ({
          role: m.role,
          content: m.content,
          evidence: m.evidence || [],
          mode:
            m.model === "deterministic"
              ? "fallback"
              : m.model?.startsWith("gemini-")
                ? "ai"
                : "direct",
          model: m.model,
        })),
      );
      setFailed("");
      setError("");
      setTab("chat");
    } catch {
      setError("Could not load that conversation.");
    }
  }

  async function removeConversation(id) {
    try {
      const res = await fetch(`/api/ai/conversations/${id}`, { method: "DELETE" });
      if (!res.ok) return;
      setConversations((prev) => prev.filter((c) => c.id !== id));
      if (conversationId === id) newConversation();
    } catch {
      // Ignore safely.
    }
  }

  async function saveConsentPatch(patch, noticeText) {
    if (!effectiveSignedIn) return;
    setMemoryNotice("");
    try {
      const res = await fetch("/api/ai/memory", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      if (!res.ok) throw new Error("Could not update privacy settings.");
      const data = await res.json();
      setPersistentMemory(Boolean(data.consent?.persistentMemoryEnabled));
      setShareBookings(Boolean(data.consent?.bookingSharingEnabled));
      setPreferredLanguage(data.consent?.preferredLanguage || "auto");
      setMemoryNotice(noticeText);
    } catch (err) {
      setMemoryNotice(err.message);
    }
  }

  async function removeMemory(id) {
    try {
      const res = await fetch(`/api/ai/memory/${id}`, { method: "DELETE" });
      if (!res.ok) return;
      setMemories((prev) => prev.filter((m) => m.id !== id));
      setMemoryNotice("Saved memory removed.");
    } catch {
      setMemoryNotice("Could not remove memory.");
    }
  }

  async function clearAllMemory() {
    if (
      !window.confirm(
        "Delete all AI conversations, saved memories, and preferences? Your Fixit bookings will not be deleted.",
      )
    ) {
      return;
    }
    try {
      const res = await fetch("/api/ai/memory", { method: "DELETE" });
      if (!res.ok) return;
      setMemories([]);
      setConversations([]);
      setPersistentMemory(false);
      setPreferredLanguage("auto");
      newConversation();
      setTab("memory");
      setMemoryNotice("All AI memories and conversations cleared. Bookings were not modified.");
    } catch {
      setMemoryNotice("Could not clear AI memory.");
    }
  }

  async function send(text) {
    const content = text.trim();
    if (!content || content.length > 1500 || pending) return;
    if (isLimited && retryIn > 0) return;

    const controller = new AbortController();
    active.current = controller;
    const timer = setTimeout(() => controller.abort(), 35000);
    setPending(content);
    setStreamingText("");
    setStatusLabel("Routing your request…");
    setDraft("");
    setFailed("");
    setError("");
    setTab("chat");

    const history = messages.slice(-10).map(({ role: r, content: c }) => ({ role: r, content: c }));
    while (
      history.length &&
      history.reduce((sum, m) => sum + m.content.length, content.length) > 10000
    ) {
      history.splice(0, 2);
    }

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          messages: [...history, { role: "user", content }],
          conversationId: conversationId || undefined,
          pagePath: pathname || "/",
          shareBookings,
          stream: true,
        }),
        signal: controller.signal,
      });

      const contentType = response.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let donePayload = null;
        let streamError = null;
        let liveText = "";

        while (true) {
          const { done, value } = await reader.read();
          if (active.current !== controller) return;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() || "";
          for (const frame of frames) {
            const eventMatch = /^event:\s*(.+)$/m.exec(frame);
            const dataMatch = /^data:\s*(.+)$/m.exec(frame);
            if (!eventMatch || !dataMatch) continue;
            const eventName = eventMatch[1].trim();
            const payload = JSON.parse(dataMatch[1]);
            if (eventName === "status") {
              setStatusLabel(payload.label || "");
            } else if (eventName === "delta") {
              liveText += payload.text || "";
              setStreamingText(liveText);
            } else if (eventName === "done") {
              donePayload = payload;
            } else if (eventName === "error") {
              streamError = payload;
            }
          }
        }

        if (active.current !== controller) return;
        if (streamError) {
          if (streamError.status === 429) {
            const seconds = Math.max(1, Number(streamError.retryAfter) || 60);
            setAvailable(false);
            setServerMode("limit_reached");
            setNow(Date.now());
            setLimitInfo({
              reason: streamError.reason || "minute_limit",
              message:
                streamError.message ||
                "The AI assistant has temporarily reached its free usage limit. Please try again later.",
              retryAt: Date.now() + seconds * 1000,
            });
            setFailed(content);
            return;
          }
          throw new Error(streamError.message || "The assistant is unavailable. Please retry.");
        }
        if (donePayload) {
          if (donePayload.conversationId) setConversationId(donePayload.conversationId);
          setMessages((previous) =>
            [
              ...previous,
              { role: "user", content },
              {
                role: "assistant",
                content: donePayload.message || liveText,
                evidence: donePayload.evidence || [],
                sources: donePayload.sources || [],
                suggestions: donePayload.suggestions || [],
                mode: donePayload.mode || "ai",
                model: donePayload.model,
              },
            ].slice(-12),
          );
          if (effectiveSignedIn) loadConversations();
          return;
        }
        throw new Error("The stream ended unexpectedly. Please retry.");
      }

      const data = await response.json();
      if (!response.ok) {
        if (response.status === 429) {
          const seconds = Math.max(
            1,
            Number(data.retryAfter) || Number(response.headers.get("retry-after")) || 60,
          );
          setAvailable(false);
          setServerMode("limit_reached");
          setNow(Date.now());
          setLimitInfo({
            reason: data.reason || "minute_limit",
            message:
              data.message ||
              "The AI assistant has temporarily reached its free usage limit. Please try again later.",
            retryAt: Date.now() + seconds * 1000,
          });
          setFailed(content);
          return;
        }
        throw new Error(data.message || "The assistant is unavailable. Please retry.");
      }
      if (active.current !== controller) return;
      if (data.conversationId) setConversationId(data.conversationId);
      setMessages((previous) =>
        [
          ...previous,
          { role: "user", content },
          {
            role: "assistant",
            content: data.message,
            evidence: data.evidence || [],
            sources: data.sources || [],
            suggestions: data.suggestions || [],
            mode: data.mode || "ai",
            model: data.model,
          },
        ].slice(-12),
      );
      if (effectiveSignedIn) loadConversations();
    } catch (failure) {
      if (active.current !== controller) return;
      setError(
        failure.name === "AbortError"
          ? "The request timed out or was stopped. Please retry."
          : failure.message,
      );
      setFailed(content);
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        active.current = null;
        setPending("");
        setStreamingText("");
        setStatusLabel("");
        input.current?.focus();
      }
    }
  }

  const pageAnswerLinks = isServicePage ? (
    <>
      Check{" "}
      <a href="#before-you-book" onClick={close}>
        pricing, provider checks &amp; privacy on this page
      </a>
      , browse{" "}
      <Link href="/homeservices" onClick={close}>
        all services
      </Link>
      , or visit{" "}
      <Link href="/profile_cu" onClick={close}>
        your Dashboard
      </Link>
      .
    </>
  ) : (
    <>
      For pricing, provider checks &amp; privacy, open the <strong>Before you book</strong> section
      on any service page, browse{" "}
      <Link href="/homeservices" onClick={close}>
        services
      </Link>
      , or visit{" "}
      <Link href="/profile_cu" onClick={close}>
        your Dashboard
      </Link>
      .
    </>
  );

  const headerSubtitle =
    available === null
      ? "Checking Google Gemini…"
      : available
        ? "Google Gemini · read-only"
        : isBusyLimit
          ? "Busy right now"
          : isLimited
            ? "Free usage limit reached"
            : "Fallback mode (AI unavailable)";

  return (
    <>
      <button
        ref={launcher}
        type="button"
        className="chat-launcher"
        aria-label="Open Fixit assistant"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setAvailable(null);
          setLimitInfo(null);
          setOpen(true);
        }}
      >
        <MessageCircle aria-hidden="true" size={23} />
      </button>
      <dialog
        ref={dialog}
        className="chat-window"
        aria-labelledby="chat-title"
        aria-describedby="chat-privacy"
        onCancel={(event) => {
          event.preventDefault();
          close();
        }}
      >
        <header className="chat-header">
          <div>
            <h2 id="chat-title">Fixit assistant</h2>
            <span>{headerSubtitle}</span>
          </div>
          <div className="chat-header-actions">
            <button type="button" aria-label="New conversation" onClick={newConversation}>
              <Plus size={18} aria-hidden="true" />
            </button>
            <button type="button" aria-label="Close assistant" onClick={close}>
              <X aria-hidden="true" />
            </button>
          </div>
        </header>
        <p className="chat-privacy" id="chat-privacy">
          Google Gemini processes AI requests. Google may use Free-tier prompts and replies to
          improve its services, and human reviewers may read them. Keep personal, confidential and
          sensitive information out of the chat.
        </p>
        <div className="chat-tabs" role="tablist" aria-label="Assistant panels">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "chat"}
            onClick={() => setTab("chat")}
          >
            Chat
          </button>
          {effectiveSignedIn && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "history"}
              onClick={() => {
                setTab("history");
                loadConversations();
              }}
            >
              <History size={14} aria-hidden="true" /> History
            </button>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={tab === "memory"}
            onClick={() => {
              setTab("memory");
              if (effectiveSignedIn) loadMemory();
            }}
          >
            <Shield size={14} aria-hidden="true" /> Privacy
          </button>
        </div>

        {tab === "history" && effectiveSignedIn && (
          <div className="chat-log chat-panel" role="tabpanel" aria-label="Conversation history">
            <div className="chat-panel-head">
              <strong>Saved conversations</strong>
              <button type="button" className="text-link text-xs" onClick={newConversation}>
                New chat
              </button>
            </div>
            {conversations.length === 0 ? (
              <p className="subtle text-sm">No saved conversations yet.</p>
            ) : (
              <ul className="chat-history-list">
                {conversations.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="chat-history-open"
                      onClick={() => openHistoryItem(item.id)}
                    >
                      <span>{item.title}</span>
                      <small>{item.messageCount} msgs</small>
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete conversation ${item.title}`}
                      onClick={() => removeConversation(item.id)}
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === "memory" && (
          <div
            className="chat-log chat-panel"
            role="tabpanel"
            aria-label="Privacy and memory controls"
          >
            <p className="text-sm">
              <strong>Memory &amp; data controls</strong>
            </p>
            <label className="chat-sharing mt-2">
              <input
                type="checkbox"
                checked={shareBookings}
                disabled={effectiveRole === "provider"}
                onChange={(event) => {
                  const next = event.target.checked;
                  setShareBookings(next);
                  if (effectiveSignedIn) {
                    saveConsentPatch(
                      { bookingSharingEnabled: next },
                      next
                        ? "Booking summary sharing enabled."
                        : "Booking summary sharing turned off.",
                    );
                  } else {
                    newConversation(false);
                  }
                }}
              />{" "}
              Allow my booking summaries to be sent to Google Gemini when requested (customer
              sign-in required).
            </label>
            {effectiveSignedIn ? (
              <>
                <label className="chat-sharing">
                  <input
                    type="checkbox"
                    checked={persistentMemory}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setPersistentMemory(next);
                      saveConsentPatch(
                        { persistentMemoryEnabled: next },
                        next ? "Persistent AI memory enabled." : "Persistent AI memory paused.",
                      );
                    }}
                  />{" "}
                  Remember helpful preferences and past service inquiries across visits.
                </label>
                <label className="chat-lang-select">
                  <span>Preferred reply language</span>
                  <select
                    value={preferredLanguage}
                    onChange={(event) => {
                      const next = event.target.value;
                      setPreferredLanguage(next);
                      saveConsentPatch({ preferredLanguage: next }, "Language preference saved.");
                    }}
                  >
                    <option value="auto">Auto-detect</option>
                    <option value="en">English</option>
                    <option value="hi">हिन्दी (Hindi)</option>
                    <option value="te">తెలుగు (Telugu)</option>
                    <option value="hinglish">Hinglish</option>
                  </select>
                </label>
                {memoryNotice && (
                  <p className="chat-memory-notice" role="status">
                    {memoryNotice}
                  </p>
                )}
                <div className="chat-panel-head mt-3">
                  <strong>Saved memories ({memories.length})</strong>
                  <button type="button" className="text-link text-xs" onClick={clearAllMemory}>
                    Clear all AI memory
                  </button>
                </div>
                {memories.length === 0 ? (
                  <p className="subtle text-xs">
                    No personal memories stored. Deleting AI memory never removes your Fixit
                    bookings.
                  </p>
                ) : (
                  <ul className="chat-history-list">
                    {memories.map((m) => (
                      <li key={m.id}>
                        <div className="chat-memory-item">
                          <span className="chat-memory-kind">{m.kind}</span>
                          <p>{m.content}</p>
                        </div>
                        <button
                          type="button"
                          aria-label="Delete saved memory"
                          onClick={() => removeMemory(m.id)}
                        >
                          <Trash2 size={15} aria-hidden="true" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <p className="subtle text-xs mt-2">
                Sign in to save conversation history, language preferences, or optional AI memory.
              </p>
            )}
          </div>
        )}

        {tab === "chat" && (
          <>
            <div
              className="chat-log"
              ref={log}
              role="log"
              aria-label="Conversation"
              aria-live="polite"
              aria-relevant="additions"
              tabIndex={0}
            >
              <p className="chat-bubble">
                Hello! Ask about Fixit services, prices under a budget, booking steps, safety
                checks, or a maintenance concern in English, Hindi, Telugu, or Hinglish.
              </p>
              {messages.map((message, i) => (
                <div key={i} className={`chat-bubble chat-${message.role}`}>
                  <span className="sr-only">{message.role === "user" ? "You" : "Assistant"}: </span>
                  {message.role === "assistant" && message.mode === "fallback" && (
                    <span className="chat-mode-tag">Fixit data fallback (not AI)</span>
                  )}
                  {message.role === "assistant" && message.mode === "ai" && message.model && (
                    <span className="chat-mode-tag">{message.model}</span>
                  )}
                  <FormattedMessage text={message.content} />
                  {message.role === "assistant" && (
                    <>
                      <EvidenceCards items={message.evidence} onNavigate={close} />
                      <SourceList sources={message.sources} onNavigate={close} />
                    </>
                  )}
                </div>
              ))}
              {pending && (
                <>
                  <p className="chat-bubble chat-user">{pending}</p>
                  {streamingText ? (
                    <div className="chat-bubble chat-assistant">
                      <FormattedMessage text={streamingText} />
                    </div>
                  ) : (
                    <p role="status" className="chat-status-line">
                      {statusLabel || "Working on your question…"}
                    </p>
                  )}
                </>
              )}
              {failed && !pending && (
                <div className="chat-bubble chat-user chat-unsent">
                  <span className="sr-only">You (not sent): </span>
                  <p>{failed}</p>
                  <span className="chat-unsent-label">
                    {isBusyLimit
                      ? "Not sent yet — assistant is busy"
                      : isLimited
                        ? "Not sent yet — usage limit reached"
                        : "Not sent — retry or edit below"}
                  </span>
                </div>
              )}
            </div>
            <div className="chat-controls">
              {isLimited ? (
                <div className="chat-limit-notice" role="status">
                  <p>
                    <strong>{limitInfo.message}</strong>
                  </p>
                  <p>{pageAnswerLinks}</p>
                  {failed && (
                    <div className="chat-retry-actions">
                      <button
                        type="button"
                        disabled={!canRetry}
                        onClick={() => {
                          if (canRetry) send(failed);
                        }}
                      >
                        {canRetry
                          ? "Retry message"
                          : isDailyLimit
                            ? "Retry unavailable today"
                            : `Retry available in ${formatCountdown(retryIn)}`}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDraft(failed);
                          setFailed("");
                        }}
                      >
                        Copy to box
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                serverMode === "unavailable" && (
                  <p className="chat-limit-notice chat-retry-ready" role="status">
                    Google Gemini is not configured right now — deterministic service lookup, price
                    guides, and safety checks still work. {pageAnswerLinks}
                  </p>
                )
              )}
              {failed && !pending && !error && !isLimited && (
                <div className="chat-limit-notice chat-retry-ready" role="status">
                  <p>Your last question is still saved and ready to send.</p>
                  <div className="chat-retry-actions">
                    <button type="button" onClick={() => send(failed)}>
                      Retry message
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDraft(failed);
                        setFailed("");
                        input.current?.focus();
                      }}
                    >
                      Edit in box
                    </button>
                  </div>
                </div>
              )}
              {(() => {
                const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
                const activeSuggestions =
                  messages.length === 0
                    ? suggestions
                    : Array.isArray(lastAssistant?.suggestions) && lastAssistant.suggestions.length
                      ? lastAssistant.suggestions.slice(0, 3)
                      : [];
                if (!activeSuggestions.length || pending) return null;
                return (
                  <div className="chat-suggestions" aria-label="Suggested follow-ups">
                    {activeSuggestions.map((text) => (
                      <button
                        key={text}
                        type="button"
                        disabled={Boolean(pending) || (isLimited && retryIn > 0)}
                        onClick={() => send(text)}
                      >
                        {text}
                      </button>
                    ))}
                  </div>
                );
              })()}
              {error && (
                <div role="alert">
                  <p>{error}</p>
                  <div className="chat-retry-actions">
                    <button type="button" disabled={Boolean(pending)} onClick={() => send(failed)}>
                      Retry message
                    </button>
                    {failed && (
                      <button
                        type="button"
                        disabled={Boolean(pending)}
                        onClick={() => {
                          setDraft(failed);
                          setFailed("");
                          setError("");
                          input.current?.focus();
                        }}
                      >
                        Edit in box
                      </button>
                    )}
                  </div>
                </div>
              )}
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  send(draft);
                }}
              >
                <label htmlFor="chat-message" className="sr-only">
                  Message to Fixit assistant
                </label>
                <textarea
                  ref={input}
                  id="chat-message"
                  value={draft}
                  maxLength={1500}
                  rows={2}
                  disabled={isLimited && retryIn > 0}
                  placeholder={
                    isBusyLimit
                      ? `Finishing another reply — wait ${formatCountdown(retryIn)}`
                      : isLimited && retryIn > 0
                        ? "Usage limit reached — see details above"
                        : "Ask a question (EN / HI / TE / Hinglish)…"
                  }
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      !event.nativeEvent.isComposing
                    ) {
                      event.preventDefault();
                      send(draft);
                    }
                  }}
                />
                {pending ? (
                  <button
                    type="button"
                    aria-label="Stop generation"
                    className="chat-stop-btn"
                    onClick={stopGeneration}
                  >
                    <Square size={18} aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    aria-label="Send message"
                    disabled={(isLimited && retryIn > 0) || !draft.trim()}
                  >
                    <Send size={20} aria-hidden="true" />
                  </button>
                )}
              </form>
              <div className="chat-bottom">
                <small>{draft.length}/1500 · Enter to send</small>
                <button type="button" onClick={newConversation}>
                  Clear conversation
                </button>
              </div>
            </div>
          </>
        )}
      </dialog>
    </>
  );
}
