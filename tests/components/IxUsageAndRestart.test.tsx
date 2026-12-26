import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import IxUsageFooter from "@/components/codex/IxUsageFooter";
import { CodexIxControls } from "@/components/codex/CodexIxControls";
import { IX_USAGE_SCRIPT_CODE } from "@/components/codex/CodexIxQuickSetup";
import type { Provider, UsageResult } from "@/types";
import { createTestQueryClient } from "../utils/testQueryClient";

const refetchMock = vi.fn();
const useUsageQueryMock = vi.fn();
const restartChatGPTAppMock = vi.fn();
const restartVsCodeMock = vi.fn();
const providerUpdateMock = vi.fn().mockResolvedValue(undefined);
const providerSwitchMock = vi.fn().mockResolvedValue(undefined);
const readLiveProviderSettingsMock = vi.fn();
const testApiEndpointsMock = vi.fn();
const checkEnvConflictsMock = vi.fn();

vi.mock("@/lib/query/queries", () => ({
  useUsageQuery: (...args: unknown[]) => useUsageQueryMock(...args),
}));

vi.mock("@/lib/api/providers", () => ({
  providersApi: {
    update: (...args: unknown[]) => providerUpdateMock(...args),
    switch: (...args: unknown[]) => providerSwitchMock(...args),
  },
}));

vi.mock("@/lib/api/vscode", () => ({
  vscodeApi: {
    getLiveProviderSettings: (...args: unknown[]) =>
      readLiveProviderSettingsMock(...args),
    testApiEndpoints: (...args: unknown[]) => testApiEndpointsMock(...args),
  },
}));

vi.mock("@/lib/api/env", () => ({
  checkEnvConflicts: (...args: unknown[]) => checkEnvConflictsMock(...args),
}));

vi.mock("@/lib/api/settings", () => ({
  settingsApi: {
    openExternal: vi.fn(),
    restartChatGPTApp: (...args: unknown[]) => restartChatGPTAppMock(...args),
    restartVsCode: (...args: unknown[]) => restartVsCodeMock(...args),
    save: vi.fn(),
    hasCodexUnifyHistoryBackup: vi.fn().mockResolvedValue(false),
    migrateCodexUnifiedHistory: vi.fn(),
    restoreCodexUnifiedHistory: vi.fn(),
  },
}));

vi.mock("@/lib/query", () => ({
  useSettingsQuery: () => ({
    data: {
      unifyCodexSessionHistory: true,
      unifyCodexMigrateExisting: false,
    },
  }),
}));

vi.mock("@/components/codex/CodexIxQuickSetup", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/codex/CodexIxQuickSetup")
    >();
  return {
    ...actual,
    CodexIxQuickSetup: ({
      onApplied,
    }: {
      onApplied: (selection?: { model: string; effort: string }) => void;
    }) => (
      <button
        type="button"
        onClick={() => onApplied({ model: "gpt-6.3-astra", effort: "low" })}
      >
        trigger-applied
      </button>
    ),
  };
});

function runIxExtractor(response: unknown) {
  const scriptObj = new Function(
    `return ${IX_USAGE_SCRIPT_CODE.replace(/\{\{baseUrl\}\}/g, "https://code.gogoais.com/v1").replace(/\{\{apiKey\}\}/g, "sk-test-1234567890abcdef")}`,
  )() as { extractor: (resp: unknown) => Array<{ extra?: string }> };
  const rows = scriptObj.extractor(response);
  const meta = JSON.parse(rows[0].extra || "{}");
  return { rows, meta };
}

describe("IX_USAGE_SCRIPT_CODE extractor", () => {
  it("never leaks admin wallet balance as key quota in unrestricted mode and keeps 0 days_until_expiry", () => {
    const { rows, meta } = runIxExtractor({
      mode: "unrestricted",
      isValid: true,
      planName: "钱包余额",
      name: "codex-alice",
      group: "codex-vip",
      multiplier: "1.5x",
      status: "active",
      remaining: 999767432.49,
      balance: 999767432.49,
      expires_at: "2026-12-26T23:59:59+08:00",
      days_until_expiry: 0,
      usage: {
        today: { cost: 1.5, actual_cost: 2.25 },
        total: { cost: 10.0, actual_cost: 15.0 },
      },
      daily_usage: [
        { date: "2026-12-25", actual_cost: 4.5 },
        { date: "2026-12-26", actual_cost: 2.25 },
      ],
    });

    expect(rows).toHaveLength(1);
    expect(meta.keyName).toBe("codex-alice");
    expect(meta.group).toBe("codex-vip");
    expect(meta.multiplier).toBe("1.5x");
    expect(meta.totalQuota).toBeUndefined();
    expect(meta.totalRemaining).toBeUndefined();
    expect(meta.hasRateLimit).toBe(false);
    expect(meta.rateLimits).toEqual([]);
    expect(meta.todayUsd).toBe(2.25);
    expect(meta.last30Usd).toBe(6.75);
    expect(meta.allTimeUsd).toBe(15.0);
    expect(meta.daysUntilExpiry).toBe(0);
  });

  it("maps quota object to totalQuota instead of 7d rate limit in quota_limited mode", () => {
    const { meta } = runIxExtractor({
      mode: "quota_limited",
      isValid: true,
      name: "codex-bob",
      group: "codex",
      multiplier: "1x",
      status: "active",
      quota: { limit: 20, used: 5.5, remaining: 14.5, unit: "USD" },
      extra_quota: 10,
      extra_quota_used: 2,
      extra_quota_remaining: 8,
      usage: {
        today: { actual_cost: 1.25 },
        total: { actual_cost: 5.5 },
      },
    });

    expect(meta.totalQuota).toBe(20);
    expect(meta.totalUsed).toBe(5.5);
    expect(meta.totalRemaining).toBe(14.5);
    expect(meta.extraQuota).toBe(10);
    expect(meta.extraUsed).toBe(2);
    expect(meta.extraRemaining).toBe(8);
    expect(meta.hasRateLimit).toBe(false);
    expect(meta.rateLimits).toEqual([]);
  });
});

describe("IxUsageFooter UI", () => {
  beforeEach(() => {
    refetchMock.mockReset();
    useUsageQueryMock.mockReset();
  });

  it("renders prominent left refresh button and clear unlimited states without admin balance", async () => {
    const user = userEvent.setup();
    const { rows } = runIxExtractor({
      mode: "unrestricted",
      isValid: true,
      name: "codex-alice",
      group: "codex-vip",
      multiplier: "1x",
      status: "active",
      balance: 999767432.49,
      usage: {
        today: { actual_cost: 0.5 },
        total: { actual_cost: 3.25 },
      },
    });

    const usageResult: UsageResult = {
      success: true,
      data: rows as UsageResult["data"],
    };
    useUsageQueryMock.mockReturnValue({
      data: usageResult,
      isFetching: false,
      isError: false,
      lastQueriedAt: Date.now() - 120_000,
      refetch: refetchMock,
    });

    const provider: Provider = {
      id: "ix-gogoai-16vwdn7",
      name: "codex-16vwdn7",
      category: "third_party",
      settingsConfig: { apiKey: "sk-1234567890abcdef" },
      meta: { providerType: "ix_gogoai" },
    };

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <IxUsageFooter
          provider={provider}
          providerId={provider.id}
          appId="codex"
          usageEnabled={true}
        />
      </QueryClientProvider>,
    );

    const refreshBtn = screen.getByRole("button", { name: /^刷新$/ });
    expect(refreshBtn).toBeInTheDocument();
    expect(screen.getByText("codex-alice")).toBeInTheDocument();
    expect(screen.getByText("codex-vip")).toBeInTheDocument();
    expect(screen.getByText("长期有效")).toBeInTheDocument();
    expect(screen.getByText("无 5h / 1d / 7d 周期限制")).toBeInTheDocument();
    expect(screen.queryByText(/999767432/)).not.toBeInTheDocument();

    // Auto-syncs real keyName back to generic codex-16vwdn7 provider title
    await waitFor(() => {
      expect(providerUpdateMock).toHaveBeenCalledWith(
        expect.objectContaining({ name: "codex-alice" }),
        "codex",
        "ix-gogoai-16vwdn7",
      );
    });

    await user.click(refreshBtn);
    expect(refetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows low-quota warning banner when remaining quota is below 10%", () => {
    const { rows } = runIxExtractor({
      mode: "quota_limited",
      isValid: true,
      name: "codex-low",
      group: "codex",
      multiplier: "1x",
      status: "active",
      quota: { limit: 20, used: 18.8, remaining: 1.2, unit: "USD" },
      usage: { today: { actual_cost: 1.0 }, total: { actual_cost: 18.8 } },
    });

    useUsageQueryMock.mockReturnValue({
      data: { success: true, data: rows },
      isFetching: false,
      isError: false,
      lastQueriedAt: Date.now(),
      refetch: refetchMock,
    });

    const provider: Provider = {
      id: "ix-low",
      name: "codex-low",
      category: "third_party",
      settingsConfig: { apiKey: "sk-1234567890abcdef" },
      meta: { providerType: "ix_gogoai", ixKeyName: "codex-low" },
    };

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <IxUsageFooter
          provider={provider}
          providerId={provider.id}
          appId="codex"
          usageEnabled={true}
        />
      </QueryClientProvider>,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/剩余额度不足 10%/);
  });
});

describe("CodexIxControls restart dialog", () => {
  beforeEach(() => {
    restartChatGPTAppMock.mockReset();
    restartVsCodeMock.mockReset();
  });

  it("disables 稍后重启 while restarting and re-enables with inline error on failure", async () => {
    const user = userEvent.setup();
    let rejectRestart!: (err: Error) => void;
    restartChatGPTAppMock.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectRestart = reject;
        }),
    );

    const queryClient = createTestQueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <CodexIxControls currentId="ix-1" providers={{}} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole("button", { name: "trigger-applied" }));

    const laterBtn = screen.getByRole("button", { name: "稍后重启" });
    expect(laterBtn).toBeEnabled();

    const restartButtons = screen.getAllByRole("button", {
      name: /重启 ChatGPT（含 Codex）/,
    });
    await user.click(restartButtons[0]);

    expect(laterBtn).toBeDisabled();

    rejectRestart(new Error("未能找到 ChatGPT 进程"));

    await waitFor(() => {
      expect(laterBtn).toBeEnabled();
    });
    expect(screen.getByText("未能找到 ChatGPT 进程")).toBeInTheDocument();
  });

  it("opens one-click environment diagnostics modal and reports check statuses", async () => {
    const user = userEvent.setup();
    readLiveProviderSettingsMock.mockResolvedValue({
      auth: { OPENAI_API_KEY: "sk-1234567890abcdef" },
      config: 'base_url = "https://code.gogoais.com/v1"',
    });
    checkEnvConflictsMock.mockResolvedValue([]);
    testApiEndpointsMock.mockResolvedValue([{ latency: 128, status: 401 }]);

    const queryClient = createTestQueryClient();
    const provider: Provider = {
      id: "ix-1",
      name: "codex-alice",
      category: "third_party",
      settingsConfig: {
        apiKey: "sk-1234567890abcdef",
        config: 'base_url = "https://code.gogoais.com/v1"',
      },
      meta: { providerType: "ix_gogoai" },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <CodexIxControls currentId="ix-1" providers={{ "ix-1": provider }} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByRole("button", { name: /一键诊断当前 Codex 环境/ }));

    expect(await screen.findByText("Codex 环境一键诊断")).toBeInTheDocument();
    expect(
      await screen.findByText(/实盘 Key 与线路.*均已同步写入/),
    ).toBeInTheDocument();
    expect(await screen.findByText(/延迟 128 ms/)).toBeInTheDocument();
  });
});
