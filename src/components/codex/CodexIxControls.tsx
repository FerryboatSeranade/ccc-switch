import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { isLinux } from "@/lib/platform";
import { useCallback, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Stethoscope,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "@/lib/toast";
import type { Provider, Settings } from "@/types";
import { settingsApi } from "@/lib/api/settings";
import { providersApi } from "@/lib/api/providers";
import { vscodeApi } from "@/lib/api/vscode";
import { checkEnvConflicts } from "@/lib/api/env";
import { useSettingsQuery } from "@/lib/query";
import { subscriptionKeys } from "@/lib/query/subscription";
import { usageKeys } from "@/lib/query/usage";
import {
  extractCodexBaseUrl,
  extractCodexExperimentalBearerToken,
} from "@/utils/codexConfigUtils";
import { CodexIxQuickSetup } from "./CodexIxQuickSetup";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { cn } from "@/lib/utils";

type DiagnosticStatus = "pass" | "warn" | "fail";
type DiagnosticItem = {
  id: string;
  label: string;
  status: DiagnosticStatus;
  detail: string;
  action?: "reapply" | "syncHistory" | "restartApp";
};

function resolveProviderKey(provider?: Provider): string {
  const config = provider?.settingsConfig ?? {};
  const candidates = [
    config.auth?.OPENAI_API_KEY,
    config.env?.OPENAI_API_KEY,
    config.apiKey,
    config.api_key,
    extractCodexExperimentalBearerToken(
      typeof config.config === "string" ? config.config : "",
    ),
  ];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item.trim();
  }
  return "";
}

export function CodexIxControls({
  slot,
  currentId,
  providers,
}: {
  slot?: HTMLDivElement | null;
  currentId: string;
  providers: Record<string, Provider>;
}) {
  const [guide, setGuide] = useState(false);
  const [appliedSelection, setAppliedSelection] = useState<{
    model: string;
    effort: string;
  }>();
  const appId = "codex";
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: settings } = useSettingsQuery();
  const [isRestartingApp, setIsRestartingApp] = useState(false);
  const [isRestartingVsCode, setIsRestartingVsCode] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const isRestarting = isRestartingApp || isRestartingVsCode;
  const [isSavingUnifyHistory, setIsSavingUnifyHistory] = useState(false);
  const [isMigratingUnifiedHistory, setIsMigratingUnifiedHistory] =
    useState(false);
  const [showUnifyEnableConfirm, setShowUnifyEnableConfirm] = useState(false);
  const [showUnifyDisableConfirm, setShowUnifyDisableConfirm] = useState(false);
  const [hasUnifyBackup, setHasUnifyBackup] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagRunning, setDiagRunning] = useState(false);
  const [diagReapplying, setDiagReapplying] = useState(false);
  const [diagItems, setDiagItems] = useState<DiagnosticItem[]>([]);
  const handleCodexQuickConfigured = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["providers", appId] }),
      queryClient.invalidateQueries({
        queryKey: usageKeys.script("default", appId),
      }),
      queryClient.invalidateQueries({
        queryKey: subscriptionKeys.quota(appId),
      }),
      queryClient.invalidateQueries({ queryKey: ["codex_oauth", "quota"] }),
    ]);
  }, [appId, queryClient]);

  const handleRestartApp = useCallback(async () => {
    if (isRestartingApp || isRestartingVsCode) return;

    setRestartError(null);
    setIsRestartingApp(true);
    toast.info(
      t("provider.restartAppStarting", {
        defaultValue: "Restarting ChatGPT...",
      }),
    );
    try {
      await settingsApi.restartChatGPTApp();
      setGuide(false);
      toast.success(
        t("provider.restartAppSuccess", {
          defaultValue: "ChatGPT restarted",
        }),
      );
    } catch (error) {
      setGuide(true);
      console.error("[ProviderList] Failed to restart ChatGPT", error);
      const message =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : t("provider.restartAppFailed", {
                defaultValue: "Failed to restart ChatGPT",
              });
      const resolvedMessage =
        message ||
        t("provider.restartAppFailed", {
          defaultValue: "Failed to restart ChatGPT",
        });
      setRestartError(resolvedMessage);
      toast.error(resolvedMessage);
    } finally {
      setIsRestartingApp(false);
    }
  }, [isRestartingApp, isRestartingVsCode, t]);

  const handleRestartVsCode = useCallback(async () => {
    if (isRestartingVsCode || isRestartingApp) return;

    setRestartError(null);
    setIsRestartingVsCode(true);
    toast.info(
      t("provider.restartVsCodeStarting", {
        defaultValue: "Restarting VS Code...",
      }),
    );
    try {
      await settingsApi.restartVsCode();
      if (isLinux()) {
        toast.info(
          "请在 VS Code 命令面板执行 Developer: Reload Window 以重新加载扩展",
        );
        return;
      }
      setGuide(false);
      toast.success(
        t("provider.restartVsCodeSuccess", {
          defaultValue: "VS Code restarted",
        }),
      );
    } catch (error) {
      setGuide(true);
      console.error("[ProviderList] Failed to restart VS Code", error);
      const message =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : t("provider.restartVsCodeFailed", {
                defaultValue: "Failed to restart VS Code",
              });
      const resolvedMessage =
        message ||
        t("provider.restartVsCodeFailed", {
          defaultValue: "Failed to restart VS Code",
        });
      setRestartError(resolvedMessage);
      toast.error(resolvedMessage);
    } finally {
      setIsRestartingVsCode(false);
    }
  }, [isRestartingApp, isRestartingVsCode, t]);

  const unifyCodexSessionHistory = settings?.unifyCodexSessionHistory ?? true;
  const showRestoreUnifyOption =
    hasUnifyBackup || (settings?.unifyCodexMigrateExisting ?? false);

  const saveUnifyCodexHistory = useCallback(
    async (updates: Partial<Settings>): Promise<boolean> => {
      if (!settings || isSavingUnifyHistory) return false;

      setIsSavingUnifyHistory(true);
      try {
        await settingsApi.save({ ...settings, ...updates });
        await queryClient.invalidateQueries({ queryKey: ["settings"] });
        toast.success(
          updates.unifyCodexSessionHistory
            ? t("provider.unifySessionEnabled", {
                defaultValue: "Unified session history enabled",
              })
            : t("provider.unifySessionDisabled", {
                defaultValue: "Unified session history disabled",
              }),
        );
        return true;
      } catch (error) {
        console.error("[ProviderList] Failed to update unified history", error);
        toast.error(
          t("provider.unifySessionSaveFailed", {
            defaultValue: "Failed to update unified session history",
          }),
        );
        return false;
      } finally {
        setIsSavingUnifyHistory(false);
      }
    },
    [isSavingUnifyHistory, queryClient, settings, t],
  );

  const handleUnifySessionClick = useCallback(() => {
    if (isSavingUnifyHistory) return;

    if (unifyCodexSessionHistory) {
      void settingsApi
        .hasCodexUnifyHistoryBackup()
        .catch(() => false)
        .then((hasBackup) => {
          setHasUnifyBackup(hasBackup);
          setShowUnifyDisableConfirm(true);
        });
      return;
    }

    setShowUnifyEnableConfirm(true);
  }, [isSavingUnifyHistory, unifyCodexSessionHistory]);

  const handleUnifyEnableConfirm = useCallback(
    (migrateExisting: boolean) => {
      setShowUnifyEnableConfirm(false);
      void saveUnifyCodexHistory({
        unifyCodexSessionHistory: true,
        unifyCodexMigrateExisting: migrateExisting,
      });
    },
    [saveUnifyCodexHistory],
  );

  const handleUnifyDisableConfirm = useCallback(
    async (restoreBackup: boolean) => {
      setShowUnifyDisableConfirm(false);
      const saved = await saveUnifyCodexHistory({
        unifyCodexSessionHistory: false,
        unifyCodexMigrateExisting: false,
      });
      if (!saved || !restoreBackup) return;

      try {
        const result = await settingsApi.restoreCodexUnifiedHistory();
        if (result.skippedReason) {
          toast.info(
            result.skippedReason === "unify_toggle_on"
              ? t("settings.unifyCodexHistoryRestoreSkippedToggleOn")
              : t("settings.unifyCodexHistoryRestoreNothing"),
          );
          return;
        }
        toast.success(
          t("settings.unifyCodexHistoryRestoreCompleted", {
            files: result.restoredJsonlFiles,
            rows: result.restoredStateRows,
          }),
        );
      } catch (error) {
        console.error("Failed to restore codex unified history:", error);
        toast.error(t("settings.unifyCodexHistoryRestoreFailed"));
      }
    },
    [saveUnifyCodexHistory, t],
  );

  const handleMigrateUnifiedHistory = useCallback(async () => {
    if (
      isMigratingUnifiedHistory ||
      isSavingUnifyHistory ||
      !unifyCodexSessionHistory
    ) {
      return;
    }

    setIsMigratingUnifiedHistory(true);
    toast.info(
      t("provider.unifyHistoryMigrationStarting", {
        defaultValue: "正在同步 Codex 历史到统一桶...",
      }),
    );
    try {
      const result = await settingsApi.migrateCodexUnifiedHistory();
      await queryClient.invalidateQueries({ queryKey: ["settings"] });

      if (result.skippedReason) {
        const messageKey =
          result.skippedReason === "already_migrated"
            ? "provider.unifyHistoryMigrationAlreadyDone"
            : result.skippedReason === "live_not_unified"
              ? "provider.unifyHistoryMigrationLiveNotUnified"
              : result.skippedReason === "unify_toggle_off"
                ? "provider.unifyHistoryMigrationToggleOff"
                : "provider.unifyHistoryMigrationSkipped";
        toast.info(
          t(messageKey, {
            reason: result.skippedReason,
            defaultValue: `同步已跳过：${result.skippedReason}`,
          }),
        );
        return;
      }

      toast.success(
        t("provider.unifyHistoryMigrationCompleted", {
          files: result.migratedJsonlFiles,
          rows: result.migratedStateRows,
          defaultValue: `已同步历史：${result.migratedJsonlFiles} 个会话文件、${result.migratedStateRows} 条索引记录`,
        }),
      );
    } catch (error) {
      console.error("[ProviderList] Failed to migrate unified history", error);
      toast.error(
        t("provider.unifyHistoryMigrationFailed", {
          defaultValue: "同步 Codex 历史到统一桶失败",
        }),
      );
    } finally {
      setIsMigratingUnifiedHistory(false);
    }
  }, [
    isMigratingUnifiedHistory,
    isSavingUnifyHistory,
    queryClient,
    t,
    unifyCodexSessionHistory,
  ]);

  const runDiagnostics = useCallback(async () => {
    setDiagRunning(true);
    try {
      const activeProvider = providers[currentId];
      const expectedKey = resolveProviderKey(activeProvider);
      const expectedBaseUrl = (
        extractCodexBaseUrl(
          typeof activeProvider?.settingsConfig?.config === "string"
            ? activeProvider.settingsConfig.config
            : "",
        ) || "https://code.gogoais.com/v1"
      ).replace(/\/+$/, "");

      const items: DiagnosticItem[] = [];

      // 1. 当前激活供应商与 Key
      if (!activeProvider) {
        items.push({
          id: "provider",
          label: "当前激活供应商",
          status: "fail",
          detail: "未检测到当前激活的 Codex 供应商，请先在下方配置 API Key。",
        });
      } else if (!expectedKey) {
        items.push({
          id: "provider",
          label: "当前激活供应商",
          status: "warn",
          detail: `当前为 ${activeProvider.name}，未检测到中转 API Key（若使用官方账号可忽略）。`,
        });
      } else {
        items.push({
          id: "provider",
          label: "当前激活供应商",
          status: "pass",
          detail: `${activeProvider.name} · Key 已配置（${expectedKey.slice(0, 6)}...${expectedKey.slice(-4)}）`,
        });
      }

      // 2-4 并行执行：本地实盘配置、系统环境变量冲突、线路连通性
      const [liveResult, envResult, endpointResult] = await Promise.allSettled([
        vscodeApi.getLiveProviderSettings("codex"),
        checkEnvConflicts("codex"),
        vscodeApi.testApiEndpoints([`${expectedBaseUrl}/models`], {
          timeoutSecs: 5,
        }),
      ]);

      // 2. 本地 config.toml / auth.json 一致性
      if (liveResult.status === "fulfilled" && liveResult.value) {
        const live = liveResult.value as {
          auth?: { OPENAI_API_KEY?: string };
          config?: string;
        };
        const liveConfig = typeof live.config === "string" ? live.config : "";
        const liveBaseUrl = (extractCodexBaseUrl(liveConfig) || "").replace(
          /\/+$/,
          "",
        );
        const liveKey = (
          live.auth?.OPENAI_API_KEY ||
          extractCodexExperimentalBearerToken(liveConfig) ||
          ""
        ).trim();

        if (!expectedKey) {
          items.push({
            id: "live-config",
            label: "本地配置文件（config.toml / auth.json）",
            status: "pass",
            detail: liveBaseUrl
              ? `已读取本地配置（${liveBaseUrl}）`
              : "已读取本地官方配置",
          });
        } else if (
          liveKey === expectedKey &&
          (!liveBaseUrl || liveBaseUrl === expectedBaseUrl)
        ) {
          items.push({
            id: "live-config",
            label: "本地配置文件（config.toml / auth.json）",
            status: "pass",
            detail: `实盘 Key 与线路（${liveBaseUrl || expectedBaseUrl}）均已同步写入。`,
          });
        } else {
          items.push({
            id: "live-config",
            label: "本地配置文件（config.toml / auth.json）",
            status: "fail",
            detail:
              liveKey !== expectedKey
                ? "本地实盘 Key 与当前选中供应商不一致，需重新写入配置。"
                : `本地线路为 ${liveBaseUrl || "未设置"}，与当前选中线路 ${expectedBaseUrl} 不一致。`,
            action: "reapply",
          });
        }
      } else {
        items.push({
          id: "live-config",
          label: "本地配置文件（config.toml / auth.json）",
          status: "warn",
          detail: "暂未能读取本地实盘配置，可尝试点击「重新写入配置」。",
          action: expectedKey ? "reapply" : undefined,
        });
      }

      // 3. 系统环境变量冲突
      if (envResult.status === "fulfilled") {
        const conflicts = envResult.value || [];
        if (conflicts.length === 0) {
          items.push({
            id: "env",
            label: "系统环境变量冲突",
            status: "pass",
            detail: "未发现覆盖 Codex 的系统环境变量（如 OPENAI_API_KEY）。",
          });
        } else {
          const names = Array.from(
            new Set(conflicts.map((c) => c.varName)),
          ).join("、");
          items.push({
            id: "env",
            label: "系统环境变量冲突",
            status: "fail",
            detail: `检测到环境变量 ${names} 可能覆盖本地配置，建议在「设置 → 环境变量」中清理。`,
          });
        }
      } else {
        items.push({
          id: "env",
          label: "系统环境变量冲突",
          status: "warn",
          detail: "环境变量检查失败，请稍后重试。",
        });
      }

      // 4. 中转线路连通性
      if (endpointResult.status === "fulfilled" && endpointResult.value?.[0]) {
        const row = endpointResult.value[0];
        const ok =
          row.latency != null &&
          (row.status === 401 ||
            (row.status != null && row.status >= 200 && row.status < 300));
        if (ok) {
          items.push({
            id: "network",
            label: "中转线路连通性",
            status: (row.latency ?? 0) < 1000 ? "pass" : "warn",
            detail: `${expectedBaseUrl} 可正常访问，延迟 ${row.latency} ms。`,
          });
        } else {
          items.push({
            id: "network",
            label: "中转线路连通性",
            status: "fail",
            detail: `${expectedBaseUrl} 访问异常（${row.error || `HTTP ${row.status ?? "未知"}`}），建议在「线路」下拉切换其他线路或检查本地代理。`,
          });
        }
      } else {
        items.push({
          id: "network",
          label: "中转线路连通性",
          status: "fail",
          detail: `无法连接 ${expectedBaseUrl}，请检查网络或切换线路。`,
        });
      }

      // 5. 统一会话历史状态
      if (unifyCodexSessionHistory) {
        items.push({
          id: "history",
          label: "统一会话历史",
          status: "pass",
          detail: "已开启统一会话；如切换后看不到旧对话，可点击「同步历史」后重启客户端。",
          action: "syncHistory",
        });
      } else {
        items.push({
          id: "history",
          label: "统一会话历史",
          status: "warn",
          detail: "当前未开启统一会话，官方与中转对话历史将分开存放。",
        });
      }

      setDiagItems(items);
    } finally {
      setDiagRunning(false);
    }
  }, [currentId, providers, unifyCodexSessionHistory]);

  const handleOpenDiagnostics = useCallback(() => {
    setDiagOpen(true);
    void runDiagnostics();
  }, [runDiagnostics]);

  const handleDiagReapply = useCallback(async () => {
    if (!currentId || diagReapplying) return;
    setDiagReapplying(true);
    try {
      await providersApi.switch(currentId, "codex");
      await handleCodexQuickConfigured();
      toast.success("已重新写入配置，请重启客户端生效");
      await runDiagnostics();
    } catch (error) {
      console.error("[Diagnostics] Failed to reapply config:", error);
      toast.error("重新写入配置失败，请重试");
    } finally {
      setDiagReapplying(false);
    }
  }, [currentId, diagReapplying, handleCodexQuickConfigured, runDiagnostics]);

  const codexQuickSetup =
    appId === "codex" ? (
      <CodexIxQuickSetup
        slot={slot}
        providers={providers}
        currentId={currentId}
        onApplied={(selection) => {
          setAppliedSelection(selection);
          setRestartError(null);
          setGuide(true);
        }}
        onConfigured={handleCodexQuickConfigured}
      />
    ) : null;

  return (
    <div className="space-y-4 border-t border-border pt-4">
      <Dialog
        open={guide}
        onOpenChange={(open) => {
          if (!open && isRestarting) return;
          if (!open) setRestartError(null);
          setGuide(open);
        }}
      >
        <DialogContent
          className="max-w-md gap-4 p-6"
          onInteractOutside={(event) => {
            if (isRestarting) {
              event.preventDefault();
              return;
            }
            setRestartError(null);
            setGuide(false);
          }}
          onEscapeKeyDown={(event) => {
            if (isRestarting) {
              event.preventDefault();
            }
          }}
        >
          <DialogTitle>重启客户端以加载新配置</DialogTitle>
          <DialogDescription>
            {appliedSelection && (
              <span className="mb-1 block break-all font-medium text-foreground">
                {appliedSelection.model} · {appliedSelection.effort}
              </span>
            )}
            {isRestarting
              ? "正在重启客户端并校验配置，请稍候完成后再关闭窗口…"
              : "请先保存工作，再选择正在使用的应用。"}
          </DialogDescription>
          {restartError && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400">
              {restartError}
            </div>
          )}
          <Button
            disabled={isRestarting}
            onClick={handleRestartApp}
          >
            {isRestartingApp ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : (
              <RotateCcw className="mr-2 size-4" />
            )}
            {isRestartingApp ? "正在重启…" : "重启 ChatGPT（含 Codex）"}
          </Button>
          <Button
            variant="outline"
            disabled={isRestarting}
            onClick={handleRestartVsCode}
          >
            {isRestartingVsCode ? (
              <Loader2 className="mr-2 size-4 animate-spin" />
            ) : (
              <Code2 className="mr-2 size-4" />
            )}
            {isRestartingVsCode ? "正在重启…" : "重启 VS Code"}
          </Button>
          <Button
            variant="ghost"
            disabled={isRestarting}
            onClick={() => {
              if (isRestarting) return;
              setRestartError(null);
              setGuide(false);
            }}
          >
            稍后重启
          </Button>
        </DialogContent>
      </Dialog>
      <Dialog open={diagOpen} onOpenChange={setDiagOpen}>
        <DialogContent className="max-w-lg gap-4 p-6">
          <DialogTitle className="flex items-center gap-2">
            <Stethoscope className="size-4 text-sky-600 dark:text-sky-400" />
            Codex 环境一键诊断
          </DialogTitle>
          <DialogDescription>
            自动核对当前 Key、本地配置文件、环境变量冲突与中转线路连通性。
          </DialogDescription>

          <div className="space-y-2.5 text-xs">
            {diagRunning && diagItems.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />
                <span>正在检测环境配置与网络连通性…</span>
              </div>
            ) : (
              diagItems.map((item) => (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/30 px-3 py-2.5"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    {item.status === "pass" ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                    ) : item.status === "warn" ? (
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
                    ) : (
                      <XCircle className="mt-0.5 size-4 shrink-0 text-red-600 dark:text-red-400" />
                    )}
                    <div className="min-w-0 space-y-0.5">
                      <div className="font-medium text-foreground">
                        {item.label}
                      </div>
                      <div className="break-words text-muted-foreground">
                        {item.detail}
                      </div>
                    </div>
                  </div>
                  {item.action === "reapply" && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs"
                      disabled={diagReapplying}
                      onClick={() => void handleDiagReapply()}
                    >
                      {diagReapplying ? "写入中…" : "重新写入"}
                    </Button>
                  )}
                  {item.action === "syncHistory" && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs"
                      disabled={isMigratingUnifiedHistory}
                      onClick={() => void handleMigrateUnifiedHistory()}
                    >
                      同步历史
                    </Button>
                  )}
                </div>
              ))
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={diagRunning}
              onClick={() => void runDiagnostics()}
              className="gap-1.5"
            >
              <RefreshCw
                className={cn("size-3.5", diagRunning && "animate-spin")}
              />
              重新检测
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={isRestarting}
                onClick={() => {
                  setDiagOpen(false);
                  void handleRestartApp();
                }}
                className="gap-1.5"
              >
                <RotateCcw className="size-3.5" />
                重启 ChatGPT
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setDiagOpen(false)}
              >
                关闭
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {appId === "codex" && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <TooltipProvider delayDuration={300}>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={handleOpenDiagnostics}
                  title="一键检测 Key、本地配置文件、环境变量冲突与线路延迟"
                  aria-label="一键诊断当前 Codex 环境"
                >
                  <Stethoscope className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                  环境诊断
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                一键检测 Key、本地配置文件、环境变量冲突与线路延迟
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={unifyCodexSessionHistory ? "secondary" : "outline"}
                  size="sm"
                  className={cn(
                    "h-8 gap-1.5 text-xs",
                    unifyCodexSessionHistory &&
                      "border-sky-500/30 bg-sky-500/10 text-sky-700 hover:bg-sky-500/15 dark:text-sky-300",
                  )}
                  onClick={handleUnifySessionClick}
                  disabled={!settings || isSavingUnifyHistory}
                  title={t("provider.unifySessionTooltip", {
                    defaultValue:
                      "Use one Codex session history for official and third-party providers",
                  })}
                  aria-label={t("provider.unifySessionTooltip", {
                    defaultValue:
                      "Use one Codex session history for official and third-party providers",
                  })}
                >
                  {isSavingUnifyHistory ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <History className="h-3.5 w-3.5" />
                  )}
                  {unifyCodexSessionHistory
                    ? t("provider.unifySessionOn", {
                        defaultValue: "Unified Sessions On",
                      })
                    : t("provider.unifySession", {
                        defaultValue: "Unify Sessions",
                      })}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("provider.unifySessionTooltip", {
                  defaultValue:
                    "Use one Codex session history for official and third-party providers",
                })}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  onClick={handleMigrateUnifiedHistory}
                  disabled={
                    !settings ||
                    !unifyCodexSessionHistory ||
                    isSavingUnifyHistory ||
                    isMigratingUnifiedHistory
                  }
                  title={t("provider.unifyHistoryMigrationTooltip", {
                    defaultValue:
                      "Sync existing Codex history into the unified bucket",
                  })}
                  aria-label={t("provider.unifyHistoryMigrationTooltip", {
                    defaultValue:
                      "Sync existing Codex history into the unified bucket",
                  })}
                >
                  {isMigratingUnifiedHistory ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Shuffle className="h-3.5 w-3.5" />
                  )}
                  {isMigratingUnifiedHistory
                    ? t("provider.unifyHistoryMigrating", {
                        defaultValue: "Syncing",
                      })
                    : t("provider.unifyHistoryMigration", {
                        defaultValue: "Sync History",
                      })}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {unifyCodexSessionHistory
                  ? t("provider.unifyHistoryMigrationTooltip", {
                      defaultValue:
                        "Sync existing Codex history into the unified bucket",
                    })
                  : t("provider.unifyHistoryMigrationDisabledTooltip", {
                      defaultValue:
                        "Enable unified sessions before syncing history",
                    })}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    "h-8 gap-1.5 text-xs",
                    guide && "ring-2 ring-blue-500",
                  )}
                  onClick={handleRestartApp}
                  disabled={isRestarting}
                  title={t("provider.restartAppTooltip", {
                    defaultValue:
                      "Restart ChatGPT, which now contains Codex. Falls back to the legacy Codex App.",
                  })}
                  aria-label={t("provider.restartAppTooltip", {
                    defaultValue:
                      "Restart ChatGPT, which now contains Codex. Falls back to the legacy Codex App.",
                  })}
                >
                  {isRestartingApp ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                  {isRestartingApp
                    ? t("provider.restartingApp", {
                        defaultValue: "Restarting",
                      })
                    : t("provider.restartApp", {
                        defaultValue: "Restart ChatGPT (Codex)",
                      })}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("provider.restartAppTooltip", {
                  defaultValue:
                    "Restart ChatGPT, which now contains Codex. Falls back to the legacy Codex App.",
                })}
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn(
                    "h-8 gap-1.5 text-xs",
                    guide && "ring-2 ring-blue-500",
                  )}
                  onClick={handleRestartVsCode}
                  disabled={isRestarting}
                  title={t("provider.restartVsCodeTooltip", {
                    defaultValue:
                      "Restart VS Code so the Codex extension reloads local configuration and authentication.",
                  })}
                  aria-label={t("provider.restartVsCodeTooltip", {
                    defaultValue:
                      "Restart VS Code so the Codex extension reloads local configuration and authentication.",
                  })}
                >
                  {isRestartingVsCode ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Code2 className="h-3.5 w-3.5" />
                  )}
                  {isRestartingVsCode
                    ? t("provider.restartingApp", {
                        defaultValue: "Restarting",
                      })
                    : t("provider.restartVsCode", {
                        defaultValue: "Restart VS Code",
                      })}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("provider.restartVsCodeTooltip", {
                  defaultValue:
                    "Restart VS Code so the Codex extension reloads local configuration and authentication.",
                })}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      )}

      <ConfirmDialog
        isOpen={showUnifyEnableConfirm}
        title={t("confirm.unifyCodexHistory.title")}
        message={t("confirm.unifyCodexHistory.message")}
        checkboxLabel={t("confirm.unifyCodexHistory.migrateExisting")}
        confirmText={t("confirm.unifyCodexHistory.confirm")}
        onConfirm={handleUnifyEnableConfirm}
        onCancel={() => setShowUnifyEnableConfirm(false)}
      />

      <ConfirmDialog
        isOpen={showUnifyDisableConfirm}
        title={t("confirm.unifyCodexHistoryOff.title")}
        message={t("confirm.unifyCodexHistoryOff.message")}
        checkboxLabel={
          showRestoreUnifyOption
            ? t("confirm.unifyCodexHistoryOff.restoreBackup")
            : undefined
        }
        checkboxDefaultChecked
        confirmText={t("confirm.unifyCodexHistoryOff.confirm")}
        onConfirm={(restoreBackup) =>
          void handleUnifyDisableConfirm(restoreBackup)
        }
        onCancel={() => setShowUnifyDisableConfirm(false)}
      />

      {codexQuickSetup}
    </div>
  );
}
