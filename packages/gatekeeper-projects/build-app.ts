// Runs the Projects page's Vite build. Reached directly rather than through `pnpm exec`: Vite+ runs
// tasks with a filtered environment, as upstream's gatekeeper-scheduler/build-app.ts explains.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBinEntry } from "@gadgets/scripts/bin-entry";
import { pnpmCommand } from "@gadgets/scripts/pnpm-command";

const packageDirectory = resolve(fileURLToPath(import.meta.url), "..");
const viteArgs = ["build", "-c", "vite.app.config.ts"];
const viteEntry = resolveBinEntry(packageDirectory, "vite");
const [command, argv] = viteEntry
  ? [process.execPath, [viteEntry, ...viteArgs]]
  : pnpmCommand(["exec", "vite", ...viteArgs]);
execFileSync(command, argv, { cwd: packageDirectory, stdio: "inherit" });
