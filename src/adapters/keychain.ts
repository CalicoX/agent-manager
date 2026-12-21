import { spawnSync } from "node:child_process";
import type { AccountSnapshot, EncodedSecret } from "../types.ts";

export interface KeychainBackend {
  get(service: string, account: string): EncodedSecret | null;
  set(service: string, account: string, secret: EncodedSecret): void;
  delete(service: string, account: string): boolean;
}

export function secretToHex(secret: EncodedSecret): string {
  if (secret.encoding === "hex") {
    return secret.value.trim();
  }
  return Buffer.from(secret.value, "utf8").toString("hex");
}

export function secretToUtf8(secret: EncodedSecret): string {
  if (secret.encoding === "utf8") {
    return secret.value;
  }
  return Buffer.from(secret.value, "hex").toString("utf8");
}

export function secretsEqual(a: EncodedSecret | null, b: EncodedSecret | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return secretToHex(a).toLowerCase() === secretToHex(b).toLowerCase();
}

export function parseSecurityFindOutput(stderrText: string): EncodedSecret | null {
  const hexMatch = stderrText.match(/^password:\s+0x([0-9a-fA-F]+)/m);
  if (hexMatch) {
    return { encoding: "hex", value: hexMatch[1] };
  }
  const quotedMatch = stderrText.match(/^password:\s+"(.*)"$/m);
  if (quotedMatch) {
    return { encoding: "utf8", value: quotedMatch[1] };
  }
  return null;
}

function escapeSecurityArg(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export class MacKeychainBackend implements KeychainBackend {
  get(service: string, account: string): EncodedSecret | null {
    const res = spawnSecurity(["find-generic-password", "-s", service, "-a", account, "-g"]);
    if (res.status === 44) {
      return null;
    }
    if (res.status !== 0) {
      throw new Error(
        `读取 macOS Keychain 失败 (service=${service}, account=${account}): ${res.stderr.trim() || `exit ${res.status}`}`,
      );
    }
    const parsed = parseSecurityFindOutput(res.stderr);
    if (parsed !== null) {
      return parsed;
    }
    const raw = spawnSecurity(["find-generic-password", "-s", service, "-a", account, "-w"]);
    if (raw.status === 44) {
      return null;
    }
    if (raw.status !== 0) {
      throw new Error(
        `读取 macOS Keychain 失败 (service=${service}, account=${account}): ${raw.stderr.trim() || `exit ${raw.status}`}`,
      );
    }
    return { encoding: "utf8", value: raw.stdout.replace(/\r?\n$/, "") };
  }

  set(service: string, account: string, secret: EncodedSecret): void {
    const hex = secretToHex(secret);
    if (!/^[0-9a-fA-F]*$/.test(hex)) {
      throw new Error("无效的 Keychain 凭证 hex 数据");
    }
    const cmdLine = [
      "add-generic-password",
      "-U",
      "-s",
      escapeSecurityArg(service),
      "-a",
      escapeSecurityArg(account),
      "-X",
      hex,
    ].join(" ");

    const res = spawnSecurity(["-i"], `${cmdLine}\n`);
    if (res.status !== 0) {
      throw new Error(
        `写入 macOS Keychain 失败 (service=${service}, account=${account}): ${res.stderr.trim() || `exit ${res.status}`}`,
      );
    }
  }

  delete(service: string, account: string): boolean {
    const res = spawnSecurity(["delete-generic-password", "-s", service, "-a", account]);
    if (res.status === 44) {
      return false;
    }
    if (res.status !== 0) {
      throw new Error(
        `删除 macOS Keychain 项失败 (service=${service}, account=${account}): ${res.stderr.trim() || `exit ${res.status}`}`,
      );
    }
    return true;
  }
}

function spawnSecurity(
  args: string[],
  input?: string,
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("security", args, {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error) {
    throw new Error(`调用 macOS security 命令失败: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export const ROLLBACK_ALIAS = "__rollback__";
const ALIAS_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;

export function validateAlias(alias: string): void {
  if (alias === ROLLBACK_ALIAS || alias === "-") {
    throw new Error(`别名 "${alias}" 为保留字，请换一个名称（例如 personal / work）`);
  }
  if (!ALIAS_PATTERN.test(alias)) {
    throw new Error(
      `别名 "${alias}" 不合法：仅支持字母、数字、点、下划线、连字符，且需以字母或数字开头（最长 32 字符）`,
    );
  }
}

export class KeychainVault {
  private readonly backend: KeychainBackend;
  private readonly servicePrefix: string;
  private readonly agentId?: string;
  private readonly legacyPrefixes: string[];

  constructor(backend: KeychainBackend, servicePrefix: string, agentId?: string) {
    this.backend = backend;
    this.servicePrefix = servicePrefix;
    this.agentId = agentId;
    this.legacyPrefixes =
      servicePrefix === "sagy.profile" ? [] : ["sagy.profile"];
  }

  private vaultService(alias: string, prefix = this.servicePrefix, legacy = false): string {
    if (legacy || !this.agentId) {
      return `${prefix}.${alias}`;
    }
    return `${prefix}.${this.agentId}.${alias}`;
  }

  private static readonly CHUNK_SIZE = 768;

  private loadFromService(service: string): AccountSnapshot | null {
    const first = this.backend.get(service, "snapshot");
    if (!first) return null;
    // Snapshots larger than the `security -i` single-line limit are split into
    // `snapshot`, `snapshot.1`, `snapshot.2`, ... chunks and concatenated here.
    let payload = secretToUtf8(first);
    for (let i = 1; ; i++) {
      const chunk = this.backend.get(service, `snapshot.${i}`);
      if (!chunk) break;
      payload += secretToUtf8(chunk);
    }
    const rawJson = Buffer.from(payload, "base64").toString("utf8");
    return JSON.parse(rawJson) as AccountSnapshot;
  }

  private deleteFromService(service: string): boolean {
    let removed = this.backend.delete(service, "snapshot");
    for (let i = 1; ; i++) {
      if (!this.backend.get(service, `snapshot.${i}`)) break;
      if (this.backend.delete(service, `snapshot.${i}`)) removed = true;
    }
    return removed;
  }

  saveSnapshot(alias: string, snapshot: AccountSnapshot): void {
    const payload = Buffer.from(JSON.stringify(snapshot), "utf8").toString("base64");
    const service = this.vaultService(alias);
    const chunks: string[] = [];
    for (let i = 0; i < payload.length; i += KeychainVault.CHUNK_SIZE) {
      chunks.push(payload.slice(i, i + KeychainVault.CHUNK_SIZE));
    }
    if (chunks.length === 0) chunks.push("");

    chunks.forEach((chunk, index) => {
      this.backend.set(service, index === 0 ? "snapshot" : `snapshot.${index}`, {
        encoding: "utf8",
        value: chunk,
      });
    });

    // Remove leftover chunks when the new snapshot is shorter than the previous one.
    let staleIndex = chunks.length;
    while (this.backend.get(service, `snapshot.${staleIndex}`) !== null) {
      this.backend.delete(service, `snapshot.${staleIndex}`);
      staleIndex++;
    }
  }

  loadSnapshot(alias: string): AccountSnapshot | null {
    const prefixes = [this.servicePrefix, ...this.legacyPrefixes];
    for (const prefix of prefixes) {
      const current = this.loadFromService(this.vaultService(alias, prefix));
      if (current) return current;
      if (this.agentId === "antigravity") {
        const legacySingle = this.loadFromService(this.vaultService(alias, prefix, true));
        if (legacySingle) return legacySingle;
      }
    }
    return null;
  }

  deleteSnapshot(alias: string): boolean {
    let removed = false;
    const prefixes = [this.servicePrefix, ...this.legacyPrefixes];
    for (const prefix of prefixes) {
      if (this.deleteFromService(this.vaultService(alias, prefix))) {
        removed = true;
      }
      if (this.agentId === "antigravity") {
        if (this.deleteFromService(this.vaultService(alias, prefix, true))) {
          removed = true;
        }
      }
    }
    return removed;
  }
}
