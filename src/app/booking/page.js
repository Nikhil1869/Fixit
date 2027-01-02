import Booking from "@/components/Booking";
import { requireUser } from "@/lib/current-user";
import { HttpError } from "@/lib/http";
import { getServiceByName } from "@/data/homeservices";
import { availableDates } from "@/lib/availability";
import { notFound, redirect } from "next/navigation";

export default async function BookingPage({ searchParams }) {
  const params = await searchParams;
  const serviceInfo = typeof params.service === "string" ? getServiceByName(params.service) : null;
  if (!serviceInfo) notFound();
  const service = serviceInfo.name;
  const nowMs = Date.now();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(nowMs),
  );
  const maxDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(
    new Date(nowMs + 180 * 86400000),
  );
  const initialDate =
    typeof params.date === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(params.date) &&
    params.date >= today &&
    params.date <= maxDate
      ? params.date
      : "";
  const initialTime =
    typeof params.time === "string" && /^(?:[01]\d|2[0-3]):00$/.test(params.time)
      ? params.time
      : "";
  const userPromise = requireUser("customer").catch((error) => {
    if (error instanceof HttpError && error.status === 403) return { forbidden: true };
    if (error instanceof HttpError && error.status === 401) return null;
    throw error;
  });
  // Run auth lookup and 180-day availability + 31-day slot preload in parallel.
  const [user, availability] = await Promise.all([
    userPromise,
    availableDates(service, today, maxDate, nowMs, 31),
  ]);
  if (user?.forbidden) redirect("/homeservices");
  const { openDates, nextOpenDate, slotsByDate } = availability;
  const stateAndPin = user ? [user.state, user.pinCode].filter(Boolean).join(" - ") : "";
  const address = user ? [user.street, user.city, stateAndPin].filter(Boolean).join(", ") : null;
  return (
    <Booking
      service={service}
      address={address}
      signedIn={Boolean(user)}
      priceGuide={serviceInfo.priceGuide}
      initialToday={today}
      initialMaxDate={maxDate}
      initialOpenDates={openDates}
      initialNextOpenDate={nextOpenDate}
      initialSlotsByDate={slotsByDate}
      initialDate={initialDate}
      initialTime={initialTime}
    />
  );
}
