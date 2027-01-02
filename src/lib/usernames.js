import { randomInt } from "node:crypto";
import { User } from "@/model/user-model";

export const USERNAME_PATTERN = /^[a-zA-Z0-9_.-]+$/;
export const USERNAME_MAX_LENGTH = 50;

function trimForSuffix(base, suffix) {
  const maxBase = Math.max(1, USERNAME_MAX_LENGTH - suffix.length);
  return `${base.slice(0, maxBase)}${suffix}`;
}

export async function suggestAvailableUsernames(rawUsername, count = 3) {
  const cleaned = String(rawUsername || "")
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, "");
  const base = cleaned || "user";
  const candidateSet = new Set();
  const staticSuffixes = ["1", "2", "9", "24", "27", "99", "_1", "_2", ".1"];
  for (const suffix of staticSuffixes) {
    const candidate = trimForSuffix(base, suffix);
    if (candidate !== rawUsername && USERNAME_PATTERN.test(candidate)) {
      candidateSet.add(candidate);
    }
  }
  while (candidateSet.size < 12) {
    const suffix = String(randomInt(10, 9999));
    const candidate = trimForSuffix(base, suffix);
    if (candidate !== rawUsername && USERNAME_PATTERN.test(candidate)) {
      candidateSet.add(candidate);
    }
  }
  const candidates = [...candidateSet];
  const taken = await User.find({ username: { $in: candidates } })
    .select("username")
    .lean();
  const takenSet = new Set(taken.map((doc) => doc.username));
  return candidates.filter((candidate) => !takenSet.has(candidate)).slice(0, count);
}
