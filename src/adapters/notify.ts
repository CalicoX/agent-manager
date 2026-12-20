import { spawnSync } from "node:child_process";

export function sendMacNotification(title: string, message: string, subtitle?: string): void {
  if (process.platform !== "darwin") return;
  const args = [
    "-e",
    "on run argv",
    "-e",
    "set msg to item 1 of argv",
    "-e",
    "set ttl to item 2 of argv",
    "-e",
    "if (count of argv) >= 3 then",
    "-e",
    "  display notification msg with title ttl subtitle (item 3 of argv)",
    "-e",
    "else",
    "-e",
    "  display notification msg with title ttl",
    "-e",
    "end if",
    "-e",
    "end run",
    message,
    title,
  ];
  if (subtitle) {
    args.push(subtitle);
  }
  spawnSync("osascript", args, { stdio: "ignore" });
}
