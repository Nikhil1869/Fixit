import { existsSync } from "node:fs";
import { resolve } from "node:path";

// Zero-dependency loader for standalone Node scripts (.env.local / .env).
// Uses Node 24's built-in process.loadEnvFile; never overwrites existing env vars or logs values.
export function loadLocalEnv(cwd = process.cwd()) {
  for (const filename of [".env.local", ".env"]) {
    const filePath = resolve(cwd, filename);
    if (!existsSync(filePath)) continue;
    try {
      process.loadEnvFile(filePath);
    } catch {
      // Ignore parse/permission errors so callers fail closed if required vars remain absent.
    }
  }
}
