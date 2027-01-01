"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function pad(n) {
  return String(n).padStart(2, "0");
}

function isoFromParts(year, monthIndex, day) {
  const dt = new Date(Date.UTC(year, monthIndex, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== monthIndex || dt.getUTCDate() !== day) {
    return null;
  }
  return `${year}-${pad(monthIndex + 1)}-${pad(day)}`;
}

function parseIso(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  if (!match) return null;
  const year = Number(match[1]);
  const monthIndex = Number(match[2]) - 1;
  const day = Number(match[3]);
  return isoFromParts(year, monthIndex, day) ? { year, monthIndex, day } : null;
}

export function formatDisplayDate(iso) {
  const parts = parseIso(iso);
  if (!parts) return "";
  return `${pad(parts.day)}/${pad(parts.monthIndex + 1)}/${parts.year}`;
}

export function parseTypedDate(raw) {
  const value = (raw || "").trim();
  if (!value) return "";
  const dmy = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value);
  if (dmy) {
    return isoFromParts(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) {
    return isoFromParts(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }
  return null;
}

function readableDate(iso) {
  const parts = parseIso(iso);
  if (!parts) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(parts.year, parts.monthIndex, parts.day)));
}

export function shortDate(iso) {
  const parts = parseIso(iso);
  if (!parts) return iso;
  return new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(parts.year, parts.monthIndex, parts.day)));
}

export function friendlyDate(iso, todayIso) {
  const base = shortDate(iso);
  if (!parseIso(iso) || !parseIso(todayIso)) return base;
  const diffDays = Math.round(
    (Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${todayIso}T00:00:00Z`)) / 86400000,
  );
  if (diffDays === 0) return `Today, ${base}`;
  if (diffDays === 1) return `Tomorrow, ${base}`;
  if (diffDays > 1 && diffDays <= 7) return `${base} (in ${diffDays} days)`;
  return base;
}

export default function DatePicker({
  id = "date",
  value,
  min,
  max,
  openDates = null,
  nextOpenDate = null,
  datesLoading = false,
  onChange,
}) {
  const minParts = useMemo(() => parseIso(min), [min]);
  const maxParts = useMemo(() => parseIso(max), [max]);
  const initialParts = parseIso(value) ||
    parseIso(nextOpenDate) ||
    minParts || { year: 2026, monthIndex: 0, day: 1 };
  const hasAvailabilityMap = openDates instanceof Set;

  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(() => formatDisplayDate(value));
  const [hintError, setHintError] = useState("");
  const [view, setView] = useState({
    year: initialParts.year,
    monthIndex: initialParts.monthIndex,
  });

  useEffect(() => {
    setText(formatDisplayDate(value));
    const parts = parseIso(value);
    if (parts) setView({ year: parts.year, monthIndex: parts.monthIndex });
  }, [value]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event) {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  function openCalendar() {
    const anchor = parseIso(value) || parseIso(nextOpenDate) || minParts;
    if (anchor) setView({ year: anchor.year, monthIndex: anchor.monthIndex });
    setOpen(true);
  }

  function shiftMonth(delta) {
    setView((current) => {
      const next = new Date(Date.UTC(current.year, current.monthIndex + delta, 1));
      return { year: next.getUTCFullYear(), monthIndex: next.getUTCMonth() };
    });
  }

  const canPrev = minParts
    ? view.year > minParts.year ||
      (view.year === minParts.year && view.monthIndex > minParts.monthIndex)
    : true;
  const canNext = maxParts
    ? view.year < maxParts.year ||
      (view.year === maxParts.year && view.monthIndex < maxParts.monthIndex)
    : true;

  const calendarCells = useMemo(() => {
    const firstDay = new Date(Date.UTC(view.year, view.monthIndex, 1)).getUTCDay();
    const totalDays = new Date(Date.UTC(view.year, view.monthIndex + 1, 0)).getUTCDate();
    const cells = [];
    for (let i = 0; i < firstDay; i += 1) cells.push(null);
    for (let day = 1; day <= totalDays; day += 1) {
      const iso = isoFromParts(view.year, view.monthIndex, day);
      const outOfRange = Boolean((min && iso < min) || (max && iso > max));
      const noSlots = hasAvailabilityMap && !openDates.has(iso);
      cells.push({ day, iso, disabled: outOfRange || noSlots, noSlots: !outOfRange && noSlots });
    }
    return cells;
  }, [view, min, max, hasAvailabilityMap, openDates]);

  function commitText(raw, isBlur = false) {
    const trimmed = raw.trim();
    if (!trimmed) {
      setHintError("");
      if (value) onChange("");
      return;
    }
    const parsed = parseTypedDate(trimmed);
    if (parsed === null) {
      if (value) onChange("");
      if (isBlur || trimmed.length >= 10) {
        setHintError("Enter a valid date in DD/MM/YYYY format.");
      } else {
        setHintError("");
      }
      return;
    }
    if ((min && parsed < min) || (max && parsed > max)) {
      if (value) onChange("");
      setHintError(
        `Choose a date between ${formatDisplayDate(min)} and ${formatDisplayDate(max)}.`,
      );
      return;
    }
    setHintError("");
    if (parsed !== value) onChange(parsed);
    const parts = parseIso(parsed);
    if (parts) setView({ year: parts.year, monthIndex: parts.monthIndex });
    if (isBlur || /^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      setText(formatDisplayDate(parsed));
    }
  }

  return (
    <div className="datepicker" ref={containerRef}>
      <label className="field" htmlFor={id}>
        Select Date (India time, DD/MM/YYYY)
      </label>
      <div className="datepicker-control">
        <input
          ref={inputRef}
          id={id}
          name="date"
          type="text"
          inputMode="numeric"
          placeholder="DD/MM/YYYY"
          autoComplete="off"
          required
          value={text}
          aria-invalid={Boolean(hintError)}
          aria-describedby={hintError ? `${id}-error` : `${id}-hint`}
          onClick={() => openCalendar()}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            commitText(next, false);
          }}
          onBlur={() => commitText(text, true)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              event.preventDefault();
              setOpen(false);
            } else if (event.key === "ArrowDown" && !open) {
              event.preventDefault();
              openCalendar();
            }
          }}
        />
        <button
          type="button"
          className="datepicker-toggle"
          aria-label={open ? "Close calendar" : "Open calendar"}
          aria-expanded={open}
          aria-controls="booking-calendar"
          onClick={() => (open ? setOpen(false) : openCalendar())}
        >
          <CalendarDays size={20} aria-hidden="true" />
        </button>
      </div>
      {hintError ? (
        <p id={`${id}-error`} className="datepicker-error" role="alert">
          {hintError}
        </p>
      ) : (
        <div id={`${id}-hint`} className="subtle text-xs mt-2 space-y-1">
          <p>
            {value
              ? `Selected: ${friendlyDate(value, min)} (Asia/Kolkata)`
              : datesLoading
                ? "Checking open dates…"
                : hasAvailabilityMap && openDates.size === 0
                  ? "No days currently have open slots for this service."
                  : "Click the box or calendar icon to pick an open day, or type DD/MM/YYYY."}
          </p>
          {!value &&
            nextOpenDate &&
            (() => {
              const quickDate = nextOpenDate;
              const quickLabel = friendlyDate(quickDate, min);
              return (
                <p className="flex flex-wrap items-center gap-2">
                  <span>
                    {hasAvailabilityMap && min && !openDates.has(min) && quickDate !== min
                      ? `No slots left today (${shortDate(min)}). Next open day: ${quickLabel}`
                      : `Next open day: ${quickLabel}`}
                  </span>
                  <button
                    type="button"
                    className="text-link text-xs"
                    onClick={() => {
                      setHintError("");
                      setText(formatDisplayDate(quickDate));
                      onChange(quickDate);
                      setOpen(false);
                    }}
                  >
                    Use {quickLabel}
                  </button>
                </p>
              );
            })()}
        </div>
      )}
      {open && (
        <div
          id="booking-calendar"
          className="calendar-panel"
          role="group"
          aria-label="Choose booking date"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              setOpen(false);
              inputRef.current?.focus();
            }
          }}
        >
          <div className="calendar-header">
            <button
              type="button"
              className="calendar-nav"
              aria-label="Previous month"
              disabled={!canPrev}
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft size={18} aria-hidden="true" />
            </button>
            <strong aria-live="polite">
              {MONTHS[view.monthIndex]} {view.year}
            </strong>
            <button
              type="button"
              className="calendar-nav"
              aria-label="Next month"
              disabled={!canNext}
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          </div>
          <div className="calendar-weekdays" aria-hidden="true">
            {WEEKDAYS.map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div className="calendar-grid">
            {calendarCells.map((cell, index) =>
              cell ? (
                <button
                  key={cell.iso}
                  type="button"
                  className={cell.iso === min ? "calendar-day is-today" : "calendar-day"}
                  disabled={cell.disabled}
                  aria-pressed={cell.iso === value}
                  aria-label={
                    cell.noSlots
                      ? `${readableDate(cell.iso)} (no open slots)`
                      : readableDate(cell.iso)
                  }
                  onClick={() => {
                    setHintError("");
                    setText(formatDisplayDate(cell.iso));
                    onChange(cell.iso);
                    setOpen(false);
                    inputRef.current?.focus();
                  }}
                >
                  {cell.day}
                </button>
              ) : (
                <span key={`empty-${index}`} className="calendar-empty" aria-hidden="true" />
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}
