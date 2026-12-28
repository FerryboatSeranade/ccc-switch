import { invoke } from "@tauri-apps/api/core";

export type CcSwitchConflictMode = "skip_existing" | "overwrite";

export interface InteropContentSummary {
  totalProviders: number;
  providersByApp: Record<string, number>;
  mcpServers: number;
  prompts: number;
  skills: number;
}

export interface CcSwitchInteropStatus {
  currentDataDir: string;
  legacyDir: string;
  legacyDbPath: string;
  isSameDir: boolean;
  legacyDbExists: boolean;
  legacySchemaVersion: number | null;
  supportedSchemaVersion: number;
  legacyIsNewer: boolean;
  canImport: boolean;
  canSyncBack: boolean;
  readError?: string;
  legacySummary?: InteropContentSummary;
  localSummary: InteropContentSummary;
}

export interface CcSwitchImportOptions {
  conflictMode: CcSwitchConflictMode;
  includeProviders: boolean;
  includeMcp: boolean;
  includePrompts: boolean;
  includeSkills: boolean;
}

export interface CcSwitchSyncOptions {
  conflictMode: CcSwitchConflictMode;
  includeProviders: boolean;
  includeMcp: boolean;
  includePrompts: boolean;
  includeSkills: boolean;
}

export interface CcSwitchTransferResult {
  addedProviders: number;
  updatedProviders: number;
  skippedProviders: number;
  addedMcp: number;
  updatedMcp: number;
  skippedMcp: number;
  addedPrompts: number;
  updatedPrompts: number;
  skippedPrompts: number;
  addedSkills: number;
  updatedSkills: number;
  skippedSkills: number;
  sourceVersion?: number;
  targetVersion?: number;
  usedCompatMode: boolean;
  backupPath?: string;
  createdTargetDb: boolean;
}

export interface LegacyCcSwitchMigrationNotice {
  mode: "full_copy" | "compat_extract" | "degraded_fresh" | string;
  sourceVersion?: number;
  supportedVersion: number;
  providersImported: number;
  mcpImported: number;
  promptsImported: number;
  skillsImported: number;
  warning?: string;
}

export const ccSwitchInteropApi = {
  async inspect(): Promise<CcSwitchInteropStatus> {
    return await invoke<CcSwitchInteropStatus>("inspect_cc_switch_interop");
  },

  async importFromCcSwitch(
    options: CcSwitchImportOptions,
  ): Promise<CcSwitchTransferResult> {
    return await invoke<CcSwitchTransferResult>("import_from_cc_switch", {
      options,
    });
  },

  async syncToCcSwitch(
    options: CcSwitchSyncOptions,
  ): Promise<CcSwitchTransferResult> {
    return await invoke<CcSwitchTransferResult>("sync_to_cc_switch", {
      options,
    });
  },

  async getLegacyMigrationNotice(): Promise<LegacyCcSwitchMigrationNotice | null> {
    return await invoke<LegacyCcSwitchMigrationNotice | null>(
      "get_legacy_cc_switch_migration_notice",
    );
  },
};
