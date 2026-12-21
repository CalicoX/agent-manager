import type { DesktopController } from "./adapters/desktop.ts";
import {
  KeychainVault,
  ROLLBACK_ALIAS,
  secretToHex,
  validateAlias,
  type KeychainBackend,
} from "./adapters/keychain.ts";
import {
  createAccountAdapter,
  type AgentAccountAdapter,
} from "./agents/account-adapters.ts";
import { getAgentProfiles, loadProfiles, saveProfiles, setAgentProfiles } from "./config.ts";
import type {
  AccountSnapshot,
  FileSnapshotEntry,
  ProfileMeta,
  ProfilesStore,
  SagyConfig,
  SqliteSnapshotEntry,
} from "./types.ts";

export interface SwitcherDeps {
  config: SagyConfig;
  sagyDir: string;
  keychain: KeychainBackend;
  desktop: DesktopController;
  notify?: (title: string, message: string, subtitle?: string) => void;
  agentId?: string;
  adapter?: AgentAccountAdapter;
}

export interface SaveAccountOptions {
  alias: string;
  email?: string;
  note?: string;
}

export interface UpdateProfileOptions {
  email?: string;
  note?: string;
}

export interface SwitchAccountOptions {
  targetAlias: string;
  forceQuit?: boolean;
  noRestart?: boolean;
  alwaysOpenDesktop?: boolean;
  noNotify?: boolean;
}

export interface SwitchResult {
  fromAlias: string | null;
  toAlias: string;
  profile: ProfileMeta;
  desktopWasRunning: boolean;
  desktopRestarted: boolean;
  syncedBackPrevious: boolean;
}

function normalizedFiles(files: FileSnapshotEntry[]): unknown[] {
  return [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((file) => [file.path, file.exists, file.exists ? (file.contentBase64 ?? null) : null]);
}

function normalizedSqlite(entries: SqliteSnapshotEntry[]): unknown[] {
  return [...entries]
    .sort((a, b) =>
      `${a.dbPath}:${a.table}:${a.key}`.localeCompare(`${b.dbPath}:${b.table}:${b.key}`),
    )
    .map((entry) => [
      entry.dbPath,
      entry.table,
      entry.keyColumn,
      entry.valueColumn,
      entry.key,
      entry.exists,
      entry.exists ? entry.value : null,
    ]);
}

function normalizedSnapshot(snapshot: AccountSnapshot): string {
  const slots: Record<string, string | null> = {};
  for (const key of Object.keys(snapshot.slots ?? {}).sort()) {
    const secret = snapshot.slots[key] ?? null;
    slots[key] = secret === null ? null : secretToHex(secret);
  }
  return JSON.stringify({
    slots,
    files: normalizedFiles(snapshot.files ?? []),
    sqlite: normalizedSqlite(snapshot.sqlite ?? []),
  });
}

function snapshotMatches(a: AccountSnapshot, b: AccountSnapshot): boolean {
  return normalizedSnapshot(a) === normalizedSnapshot(b);
}

export class AccountSwitcher {
  private readonly config: SagyConfig;
  private readonly sagyDir: string;
  private readonly keychain: KeychainBackend;
  private readonly vault: KeychainVault;
  private readonly adapter: AgentAccountAdapter;
  private readonly notify?: (title: string, message: string, subtitle?: string) => void;
  readonly agentId: string;

  constructor(deps: SwitcherDeps) {
    this.config = deps.config;
    this.sagyDir = deps.sagyDir;
    this.keychain = deps.keychain;
    this.agentId = deps.agentId ?? "antigravity";
    this.vault = new KeychainVault(deps.keychain, deps.config.vaultServicePrefix, this.agentId);
    this.adapter =
      deps.adapter ??
      createAccountAdapter(this.agentId, {
        config: deps.config,
        keychain: deps.keychain,
        desktop: deps.desktop,
      });
    this.notify = deps.notify;
  }

  loadStore(): ProfilesStore {
    return loadProfiles(this.sagyDir);
  }

  private agentState(store = this.loadStore()) {
    return getAgentProfiles(store, this.agentId);
  }

  private persistState(store: ProfilesStore): void {
    saveProfiles(store, this.sagyDir);
  }

  captureLiveSnapshot(): AccountSnapshot {
    return this.adapter.capture();
  }

  private tryCaptureLiveSnapshot(): AccountSnapshot | null {
    try {
      return this.captureLiveSnapshot();
    } catch {
      return null;
    }
  }

  detectActiveAlias(): string | null {
    const store = this.loadStore();
    const state = this.agentState(store);
    const live = this.tryCaptureLiveSnapshot();
    if (live) {
      for (const profile of state.profiles) {
        const snapshot = this.vault.loadSnapshot(profile.alias);
        if (snapshot && snapshotMatches(live, snapshot)) {
          return profile.alias;
        }
      }
    }
    return state.activeAlias;
  }

  saveCurrentAccount(options: SaveAccountOptions): ProfileMeta {
    validateAlias(options.alias);
    const snapshot = this.captureLiveSnapshot();
    this.vault.saveSnapshot(options.alias, snapshot);

    const store = this.loadStore();
    const state = this.agentState(store);
    const now = new Date().toISOString();
    const email =
      options.email ?? this.adapter.detectIdentity?.(snapshot) ?? undefined;
    const existingIdx = state.profiles.findIndex((p) => p.alias === options.alias);

    let meta: ProfileMeta;
    if (existingIdx >= 0) {
      const prev = state.profiles[existingIdx];
      meta = {
        ...prev,
        email: email ?? prev.email,
        note: options.note ?? prev.note,
        updatedAt: now,
        lastUsedAt: now,
      };
      state.profiles[existingIdx] = meta;
    } else {
      meta = {
        alias: options.alias,
        email,
        note: options.note,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: now,
      };
      state.profiles.push(meta);
    }

    if (state.activeAlias && state.activeAlias !== options.alias) {
      state.previousAlias = state.activeAlias;
    }
    state.activeAlias = options.alias;
    setAgentProfiles(store, this.agentId, state);
    this.persistState(store);
    return meta;
  }

  updateProfile(alias: string, options: UpdateProfileOptions): ProfileMeta {
    const store = this.loadStore();
    const state = this.agentState(store);
    const profile = state.profiles.find((p) => p.alias === alias);
    if (!profile) {
      const available = state.profiles.map((p) => p.alias).join(", ") || "(空)";
      throw new Error(`未找到账号 "${alias}"。已保存账号: ${available}`);
    }
    profile.email = options.email ?? profile.email;
    profile.note = options.note ?? profile.note;
    profile.updatedAt = new Date().toISOString();
    setAgentProfiles(store, this.agentId, state);
    this.persistState(store);
    return profile;
  }

  removeAccount(alias: string): boolean {
    const store = this.loadStore();
    const state = this.agentState(store);
    const idx = state.profiles.findIndex((p) => p.alias === alias);
    if (idx < 0) return false;

    state.profiles.splice(idx, 1);
    if (state.activeAlias === alias) {
      state.activeAlias = state.profiles[0]?.alias ?? null;
    }
    if (state.previousAlias === alias) {
      state.previousAlias = null;
    }
    this.vault.deleteSnapshot(alias);
    setAgentProfiles(store, this.agentId, state);
    this.persistState(store);
    return true;
  }

  resolveToggleTarget(): string {
    const store = this.loadStore();
    const state = this.agentState(store);
    if (state.profiles.length < 2) {
      throw new Error(
        `当前 ${this.adapter.displayName} 仅保存了 ${state.profiles.length} 个账号，无法一键互切。请先用 "sagy save <别名> --agent ${this.agentId}" 保存至少 2 个账号。`,
      );
    }

    const active = this.detectActiveAlias();
    if (!active) {
      return state.profiles[0].alias;
    }

    if (
      state.previousAlias &&
      state.previousAlias !== active &&
      state.profiles.some((p) => p.alias === state.previousAlias)
    ) {
      return state.previousAlias;
    }

    const currentIdx = state.profiles.findIndex((p) => p.alias === active);
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % state.profiles.length : 0;
    return state.profiles[nextIdx].alias;
  }

  async toggle(options?: Omit<SwitchAccountOptions, "targetAlias">): Promise<SwitchResult> {
    const targetAlias = this.resolveToggleTarget();
    return this.switchTo({ ...options, targetAlias });
  }

  async switchTo(options: SwitchAccountOptions): Promise<SwitchResult> {
    const store = this.loadStore();
    const state = this.agentState(store);
    let targetAlias = options.targetAlias;
    if (targetAlias === "-") {
      if (!state.previousAlias) {
        throw new Error("没有可切回的上一个账号记录");
      }
      targetAlias = state.previousAlias;
    }

    const targetProfile = state.profiles.find((p) => p.alias === targetAlias);
    if (!targetProfile) {
      const available = state.profiles.map((p) => p.alias).join(", ") || "(空)";
      throw new Error(`未找到账号 "${targetAlias}"。已保存账号: ${available}`);
    }

    const targetSnapshot = this.vault.loadSnapshot(targetAlias);
    if (!targetSnapshot) {
      throw new Error(
        `账号 "${targetAlias}" 的 Keychain 快照丢失，请重新运行 "sagy save ${targetAlias} --agent ${this.agentId}"。`,
      );
    }

    const quitResult = await this.adapter.quit({ force: options.forceQuit });
    if (quitResult.wasRunning && !quitResult.exited) {
      throw new Error(
        `${this.adapter.displayName} 未能在超时时间内退出。请手动关闭后重试，或加上 --force 参数。`,
      );
    }

    const fromAlias = this.detectActiveAlias();
    const liveBeforeSwitch = this.tryCaptureLiveSnapshot();
    let syncedBackPrevious = false;

    if (liveBeforeSwitch) {
      this.vault.saveSnapshot(ROLLBACK_ALIAS, liveBeforeSwitch);
      if (fromAlias && fromAlias !== targetAlias) {
        this.vault.saveSnapshot(fromAlias, liveBeforeSwitch);
        const fromMeta = state.profiles.find((p) => p.alias === fromAlias);
        if (fromMeta) {
          fromMeta.updatedAt = new Date().toISOString();
        }
        syncedBackPrevious = true;
      }
    }

    try {
      this.adapter.apply(targetSnapshot);
    } catch (error) {
      if (liveBeforeSwitch) {
        try {
          this.adapter.apply(liveBeforeSwitch);
        } catch {
          // Best-effort rollback; user can still invoke `sagy rollback`.
        }
      }
      throw new Error(
        `切换到 "${targetAlias}" 失败（已尝试自动回滚）: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const now = new Date().toISOString();
    targetProfile.lastUsedAt = now;
    if (fromAlias && fromAlias !== targetAlias) {
      state.previousAlias = fromAlias;
    }
    state.activeAlias = targetAlias;
    setAgentProfiles(store, this.agentId, state);
    this.persistState(store);

    const shouldLaunch =
      !options.noRestart &&
      (options.alwaysOpenDesktop || (this.adapter.autoRestart && quitResult.wasRunning));
    if (shouldLaunch) {
      this.adapter.launch();
    }

    if (!options.noNotify && this.config.notifications && this.notify) {
      const detail = targetProfile.email ? `${targetAlias} (${targetProfile.email})` : targetAlias;
      const suffix = shouldLaunch ? " · 应用已重启" : "";
      this.notify(
        `Agent Manager · ${this.adapter.displayName} 账号已切换`,
        `当前生效: ${detail}${suffix}`,
      );
    }

    return {
      fromAlias,
      toAlias: targetAlias,
      profile: targetProfile,
      desktopWasRunning: quitResult.wasRunning,
      desktopRestarted: shouldLaunch,
      syncedBackPrevious,
    };
  }

  async rollback(options?: { forceQuit?: boolean; noRestart?: boolean }): Promise<boolean> {
    const rollbackSnap = this.vault.loadSnapshot(ROLLBACK_ALIAS);
    if (!rollbackSnap) {
      return false;
    }
    const quitResult = await this.adapter.quit({ force: options?.forceQuit });
    if (quitResult.wasRunning && !quitResult.exited) {
      throw new Error(`${this.adapter.displayName} 未退出，无法安全回滚。`);
    }

    this.adapter.apply(rollbackSnap);
    const store = this.loadStore();
    const state = this.agentState(store);
    if (state.previousAlias) {
      const prev = state.previousAlias;
      state.previousAlias = state.activeAlias;
      state.activeAlias = prev;
      setAgentProfiles(store, this.agentId, state);
      this.persistState(store);
    }

    const shouldLaunch =
      !options?.noRestart && this.adapter.autoRestart && quitResult.wasRunning;
    if (shouldLaunch) {
      this.adapter.launch();
    }
    return true;
  }
}
