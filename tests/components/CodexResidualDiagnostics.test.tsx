import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodexIxControls } from "@/components/codex/CodexIxControls";
import type { Provider } from "@/types";

const mocks = vi.hoisted(() => ({
  getCodexResidualDiagnostics: vi.fn(),
  purifyCodexOfficialResidual: vi.fn(),
  getLiveProviderSettings: vi.fn(),
  testApiEndpoints: vi.fn(),
  checkEnvConflicts: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}));

vi.mock("@/lib/query", () => ({
  useSettingsQuery: () => ({
    data: { unifyCodexSessionHistory: true },
  }),
}));

vi.mock("@/lib/api/settings", () => ({
  settingsApi: {
    getCodexResidualDiagnostics: () => mocks.getCodexResidualDiagnostics(),
    purifyCodexOfficialResidual: () => mocks.purifyCodexOfficialResidual(),
    restartChatGPTApp: vi.fn(async () => ({ wasRunning: true, launched: true })),
    restartVsCode: vi.fn(async () => ({ wasRunning: true, launched: true })),
    hasCodexUnifyHistoryBackup: vi.fn(async () => false),
    save: vi.fn(async () => true),
    migrateCodexUnifiedHistory: vi.fn(async () => ({
      migratedJsonlFiles: 0,
      migratedStateRows: 0,
    })),
    restoreCodexUnifiedHistory: vi.fn(async () => ({
      restoredJsonlFiles: 0,
      restoredStateRows: 0,
    })),
  },
}));

vi.mock("@/lib/api/vscode", () => ({
  vscodeApi: {
    getLiveProviderSettings: (...args: unknown[]) =>
      mocks.getLiveProviderSettings(...args),
    testApiEndpoints: (...args: unknown[]) => mocks.testApiEndpoints(...args),
  },
}));

vi.mock("@/lib/api/env", () => ({
  checkEnvConflicts: (...args: unknown[]) => mocks.checkEnvConflicts(...args),
}));

vi.mock("@/components/codex/CodexIxQuickSetup", () => ({
  CodexIxQuickSetup: () => <div data-testid="ix-quick-setup" />,
}));

const ixProvider: Provider = {
  id: "ix-1",
  name: "IX Relay",
  category: "third_party",
  settingsConfig: {
    __ccSwitchProviderType: "ix_gogoai",
    auth: { auth_mode: "apikey", OPENAI_API_KEY: "sk-ix-test-123456" },
    config:
      'model_provider = "OpenAI"\n[model_providers.OpenAI]\nbase_url = "https://code.gogoais.com/v1"\nexperimental_bearer_token = "sk-ix-test-123456"\n',
  },
};

function renderControls() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <CodexIxControls
        currentId="ix-1"
        providers={{ "ix-1": ixProvider }}
        isProxyMode={false}
      />
    </QueryClientProvider>,
  );
}

describe("CodexIxControls residual diagnostics and purify", () => {
  beforeEach(() => {
    mocks.getLiveProviderSettings.mockResolvedValue({
      auth: { OPENAI_API_KEY: "sk-ix-test-123456" },
      config: ixProvider.settingsConfig.config,
    });
    mocks.checkEnvConflicts.mockResolvedValue([]);
    mocks.testApiEndpoints.mockResolvedValue([{ status: 200, latency: 120 }]);
    mocks.getCodexResidualDiagnostics.mockResolvedValue({
      preserveOfficialAuthEnabled: true,
      authJsonHasOfficialOauth: true,
      authJsonMixedWithApiKey: true,
      authMode: "chatgpt",
      keyringStatus: "found",
      configOfficialResidualKeys: ["forced_login_method"],
      activeProfileConflicts: [],
      daemonRunning: true,
      coexistingLegacyCodexAppRunning: false,
      hasStashedOfficialLogin: false,
      currentProviderIsOfficial: false,
      isProxyMode: false,
    });
    mocks.purifyCodexOfficialResidual.mockResolvedValue({
      purified: true,
      stashedOfficialLogin: true,
      daemonStopped: true,
      modelsCacheCleared: true,
      warning: null,
    });
  });

  it("displays official login residual diagnostics and runs one-click purify", async () => {
    renderControls();

    await userEvent.click(screen.getByRole("button", { name: "一键诊断当前 Codex 环境" }));

    await waitFor(() =>
      expect(
        screen.getByText("官方账号登录残留（auth.json / 钥匙串）"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText("config.toml 官方残留键 / Profile 冲突"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("后台常驻进程（app-server / 双 App）"),
    ).toBeInTheDocument();

    const purifyButton = screen.getByRole("button", {
      name: /一键净化官方残留（不删对话）/,
    });
    await userEvent.click(purifyButton);

    await waitFor(() =>
      expect(mocks.purifyCodexOfficialResidual).toHaveBeenCalledTimes(1),
    );
  });
});
