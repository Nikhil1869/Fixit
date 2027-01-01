import { requireUser } from "@/lib/current-user";
import { profileSchema } from "@/lib/validation";
import { errorResponse, HttpError, readJson } from "@/lib/http";
import { User } from "@/model/user-model";
export async function PATCH(request) {
  try {
    const user = await requireUser();
    const raw = await readJson(request);
    const data = profileSchema.parse(raw);
    if (!user.service && (data.schedule || !data.street || !data.city || !data.state))
      throw new HttpError(
        400,
        "Customers must supply an address and cannot set provider availability.",
      );
    const update = { $set: {}, $inc: { scheduleVersion: 1 } };
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) update.$set[key] = value;
    }
    if (!user.service && Object.hasOwn(raw, "pinCode") && data.pinCode === undefined) {
      update.$unset = { pinCode: "" };
    }
    await User.updateOne({ _id: user._id }, update, { runValidators: true });
    return Response.json({
      message: "Settings saved. Existing booking contact details are preserved.",
    });
  } catch (error) {
    return errorResponse(error);
  }
}
