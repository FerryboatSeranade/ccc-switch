import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { CcSwitchInteropSection } from "@/components/settings/CcSwitchInteropSection";
import { ccSwitchInteropApi } from "@/lib/api/ccSwitchInterop";

vi.mock("@/lib/api/ccSwitchInterop", () => ({
  ccSwitchInteropApi: {
    inspect: vi.fn(),
    importFromCcSwitch: vi.fn(),
    syncToCcSwitch: vi.fn(),
    getLegacyMigrationNotice: vi.fn(),
  },
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

describe("CcSwitchInteropSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("allows readonly import and disables sync-back when legacy DB is newer (v99 > v32)", async () => {
    vi.mocked(ccSwitchInteropApi.inspect).mockResolvedValue({
      currentDataDir: "/Users/me/.codex-switch",
      legacyDir: "/Users/me/.cc-switch",
      legacyDbPath: "/Users/me/.cc-switch/cc-switch.db",
      isSameDir: false,
      legacyDbExists: true,
      legacySchemaVersion: 99,
      supportedSchemaVersion: 32,
      legacyIsNewer: true,
      canImport: true,
      canSyncBack: false,
      legacySummary: {
        totalProviders: 3,
        providersByApp: { codex: 2, claude: 1 },
        mcpServers: 2,
        prompts: 1,
        skills: 1,
      },
      localSummary: {
        totalProviders: 1,
        providersByApp: { codex: 1 },
        mcpServers: 0,
        prompts: 0,
        skills: 0,
      },
    });
    vi.mocked(ccSwitchInteropApi.importFromCcSwitch).mockResolvedValue({
      addedProviders: 2,
      updatedProviders: 0,
      skippedProviders: 1,
      addedMcp: 2,
      updatedMcp: 0,
      skippedMcp: 0,
      addedPrompts: 1,
      updatedPrompts: 0,
      skippedPrompts: 0,
      addedSkills: 1,
      updatedSkills: 0,
      skippedSkills: 0,
      sourceVersion: 99,
      targetVersion: 32,
      usedCompatMode: true,
      createdTargetDb: false,
    });

    const onImportSuccess = vi.fn();
    render(<CcSwitchInteropSection onImportSuccess={onImportSuccess} />);

    await screen.findByText(/settings\.ccSwitchInterop\.versionGuardTitle/);

    const importBtn = screen.getByRole("button", {
      name: /settings\.ccSwitchInterop\.importButton/,
    });
    const syncBtn = screen.getByRole("button", {
      name: /settings\.ccSwitchInterop\.syncButton/,
    });
    expect(importBtn).not.toBeDisabled();
    expect(syncBtn).toBeDisabled();

    fireEvent.click(importBtn);
    await waitFor(() =>
      expect(ccSwitchInteropApi.importFromCcSwitch).toHaveBeenCalledWith({
        conflictMode: "skip_existing",
        includeProviders: true,
        includeMcp: true,
        includePrompts: true,
        includeSkills: true,
      }),
    );
    await screen.findByText(/已从原版 CC Switch 导入配置/);
    expect(onImportSuccess).toHaveBeenCalledOnce();
  });

  it("shows confirmation modal and reports backup path when syncing back to compatible legacy DB", async () => {
    vi.mocked(ccSwitchInteropApi.inspect).mockResolvedValue({
      currentDataDir: "/Users/me/.codex-switch",
      legacyDir: "/Users/me/.cc-switch",
      legacyDbPath: "/Users/me/.cc-switch/cc-switch.db",
      isSameDir: false,
      legacyDbExists: true,
      legacySchemaVersion: 32,
      supportedSchemaVersion: 32,
      legacyIsNewer: false,
      canImport: true,
      canSyncBack: true,
      legacySummary: {
        totalProviders: 1,
        providersByApp: { codex: 1 },
        mcpServers: 0,
        prompts: 0,
        skills: 0,
      },
      localSummary: {
        totalProviders: 2,
        providersByApp: { codex: 2 },
        mcpServers: 1,
        prompts: 0,
        skills: 0,
      },
    });
    vi.mocked(ccSwitchInteropApi.syncToCcSwitch).mockResolvedValue({
      addedProviders: 1,
      updatedProviders: 0,
      skippedProviders: 1,
      addedMcp: 1,
      updatedMcp: 0,
      skippedMcp: 0,
      addedPrompts: 0,
      updatedPrompts: 0,
      skippedPrompts: 0,
      addedSkills: 0,
      updatedSkills: 0,
      skippedSkills: 0,
      sourceVersion: 32,
      targetVersion: 32,
      usedCompatMode: false,
      backupPath: "/Users/me/.cc-switch/backups/pre-codexswitch-sync-20261228.db",
      createdTargetDb: false,
    });

    render(<CcSwitchInteropSection />);

    const syncBtn = await screen.findByRole("button", {
      name: /settings\.ccSwitchInterop\.syncButton/,
    });
    expect(syncBtn).not.toBeDisabled();

    fireEvent.click(syncBtn);
    const confirmBtn = await screen.findByRole("button", {
      name: /settings\.ccSwitchInterop\.confirmSyncAction/,
    });
    fireEvent.click(confirmBtn);

    await waitFor(() =>
      expect(ccSwitchInteropApi.syncToCcSwitch).toHaveBeenCalledOnce(),
    );
    await screen.findByText(/pre-codexswitch-sync-20261228\.db/);
  });
});
