import { User } from "@/model/user-model";
import { AcceptedBooking } from "@/model/acceptedBooking-model";
import { offeredSlots } from "@/lib/booking-policy";
import { dbConnect } from "@/lib/mongo";

export async function availableSlots(service, date) {
  await dbConnect();
  const [providers, reserved] = await Promise.all([
    User.find({ service }).select("_id schedule").lean(),
    AcceptedBooking.find({ service, date: new Date(date), active: true })
      .select("employeeId time")
      .lean(),
  ]);
  const busy = new Set(reserved.map((b) => `${b.employeeId}:${b.time}`));
  const counts = new Map();
  for (const provider of providers) {
    for (const time of offeredSlots(provider.schedule || [], date)) {
      if (!busy.has(`${provider._id}:${time}`)) counts.set(time, (counts.get(time) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([time, providers]) => ({ time, providers }));
}

export async function availableDates(
  service,
  startDate,
  endDate,
  now = Date.now(),
  preloadDays = 0,
) {
  await dbConnect();
  const [providers, reserved] = await Promise.all([
    User.find({ service }).select("_id schedule").lean(),
    AcceptedBooking.find({
      service,
      date: {
        $gte: new Date(`${startDate}T00:00:00Z`),
        $lte: new Date(`${endDate}T00:00:00Z`),
      },
      active: true,
    })
      .select("employeeId date time")
      .lean(),
  ]);
  if (!providers.length) {
    return { openDates: [], nextOpenDate: null, ...(preloadDays ? { slotsByDate: {} } : {}) };
  }
  const busy = new Set(
    reserved.map((b) => `${b.employeeId}:${b.date.toISOString().slice(0, 10)}:${b.time}`),
  );
  const openDates = [];
  const slotsByDate = {};
  let cursor = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  const preloadEndMs = preloadDays > 0 ? cursor + (preloadDays - 1) * 86400000 : -1;
  while (cursor <= endMs) {
    const date = new Date(cursor).toISOString().slice(0, 10);
    if (cursor <= preloadEndMs) {
      const counts = new Map();
      for (const provider of providers) {
        for (const time of offeredSlots(provider.schedule || [], date, now)) {
          if (!busy.has(`${provider._id}:${date}:${time}`)) {
            counts.set(time, (counts.get(time) || 0) + 1);
          }
        }
      }
      if (counts.size > 0) {
        openDates.push(date);
        slotsByDate[date] = [...counts.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([time, providerCount]) => ({ time, providers: providerCount }));
      }
    } else {
      const hasSlot = providers.some((provider) =>
        offeredSlots(provider.schedule || [], date, now).some(
          (time) => !busy.has(`${provider._id}:${date}:${time}`),
        ),
      );
      if (hasSlot) openDates.push(date);
    }
    cursor += 86400000;
  }
  return {
    openDates,
    nextOpenDate: openDates[0] || null,
    ...(preloadDays > 0 ? { slotsByDate } : {}),
  };
}
