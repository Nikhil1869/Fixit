import { z } from "zod";
import { getServiceByName } from "@/data/homeservices";
import { availableDates, availableSlots } from "@/lib/availability";
import { errorResponse, HttpError } from "@/lib/http";
const serviceField = z.string().refine((s) => Boolean(getServiceByName(s)));
const daySchema = z.object({ service: serviceField, date: z.iso.date() });
const rangeSchema = z.object({ service: serviceField, from: z.iso.date(), to: z.iso.date() });
export async function GET(request) {
  try {
    const params = Object.fromEntries(new URL(request.url).searchParams);
    if (params.from || params.to) {
      const query = rangeSchema.parse(params);
      const startMs = Date.parse(`${query.from}T00:00:00Z`);
      const endMs = Date.parse(`${query.to}T00:00:00Z`);
      if (endMs < startMs || endMs - startMs > 185 * 86400000) {
        throw new HttpError(400, "Select a valid date range within 185 days.");
      }
      return Response.json(
        {
          ...(await availableDates(query.service, query.from, query.to)),
          timezone: "Asia/Kolkata",
          durationMinutes: 60,
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    const query = daySchema.parse(params);
    return Response.json(
      {
        slots: await availableSlots(query.service, query.date),
        timezone: "Asia/Kolkata",
        durationMinutes: 60,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
