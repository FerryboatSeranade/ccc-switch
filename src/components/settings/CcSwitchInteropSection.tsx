import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Database,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ccSwitchInteropApi,
  type CcSwitchConflictMode,
  type CcSwitchInteropStatus,
  type CcSwitchTransferResult,
} from "@/lib/api/ccSwitchInterop";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";

interface CcSwitchInteropSectionProps {
  onImportSuccess?: () => void | Promise<void>;
}

function summarizeTransfer(res: CcSwitchTransferResult): string {
  const added =
    res.addedProviders + res.addedMcp + res.addedPrompts + res.addedSkills;
  const updated =
    res.updatedProviders +
    res.updatedMcp +
    res.updatedPrompts +
    res.updatedSkills;
  const skipped =
    res.skippedProviders +
    res.skippedMcp +
    res.skippedPrompts +
    res.skippedSkills;

  const details: string[] = [];
  if (res.addedProviders || res.updatedProviders) {
    details.push(
      `供应商 +${res.addedProviders}${res.updatedProviders ? `/更新 ${res.updatedProviders}` : ""}`,
    );
  }
  if (res.addedMcp || res.updatedMcp) {
    details.push(
      `MCP +${res.addedMcp}${res.updatedMcp ? `/更新 ${res.updatedMcp}` : ""}`,
    );
  }
  if (res.addedPrompts || res.updatedPrompts) {
    details.push(
      `提示词 +${res.addedPrompts}${res.updatedPrompts ? `/更新 ${res.updatedPrompts}` : ""}`,
    );
  }
  if (res.addedSkills || res.updatedSkills) {
    details.push(
      `Skills +${res.addedSkills}${res.updatedSkills ? `/更新 ${res.updatedSkills}` : ""}`,
    );
  }

  const head = `新增 ${added} 条、更新 ${updated} 条、跳过重复 ${skipped} 条`;
  return details.length > 0 ? `${head}（${details.join("，")}）` : head;
}

export function CcSwitchInteropSection({
  onImportSuccess,
}: CcSwitchInteropSectionProps) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<CcSwitchInteropStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [importing, setImporting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [confirmSyncOpen, setConfirmSyncOpen] = useState(false);

  const [conflictMode, setConflictMode] =
    useState<CcSwitchConflictMode>("skip_existing");
  const [includeProviders, setIncludeProviders] = useState(true);
  const [includeMcp, setIncludeMcp] = useState(true);
  const [includePrompts, setIncludePrompts] = useState(true);
  const [includeSkills, setIncludeSkills] = useState(true);

  const [lastFeedback, setLastFeedback] = useState<{
    kind: "success" | "error";
    title: string;
    detail: string;
  } | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const next = await ccSwitchInteropApi.inspect();
      setStatus(next);
    } catch (err) {
      setLastFeedback({
        kind: "error",
        title: "检测原版 CC Switch 状态失败",
        detail: extractErrorMessage(err),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const anyCategorySelected =
    includeProviders || includeMcp || includePrompts || includeSkills;

  const handleImport = useCallback(async () => {
    if (!anyCategorySelected) {
      toast.warning("请至少勾选一项要导入的配置类型");
      return;
    }
    setImporting(true);
    setLastFeedback(null);
    try {
      const res = await ccSwitchInteropApi.importFromCcSwitch({
        conflictMode,
        includeProviders,
        includeMcp,
        includePrompts,
        includeSkills,
      });
      const detail =
        summarizeTransfer(res) +
        (res.usedCompatMode && res.sourceVersion != null
          ? `；原版数据库为较新版本 v${res.sourceVersion}，已通过只读兼容模式安全提取。`
          : "；原版 CC Switch 数据库未被修改。");
      setLastFeedback({
        kind: "success",
        title: "已从原版 CC Switch 导入配置",
        detail,
      });
      toast.success("从原版 CC Switch 导入完成", {
        description: detail,
        closeButton: true,
      });
      await onImportSuccess?.();
      await loadStatus();
    } catch (err) {
      const message = extractErrorMessage(err);
      setLastFeedback({
        kind: "error",
        title: "从原版 CC Switch 导入失败",
        detail: message,
      });
      toast.error("从原版 CC Switch 导入失败", {
        description: message,
        closeButton: true,
      });
    } finally {
      setImporting(false);
    }
  }, [
    anyCategorySelected,
    conflictMode,
    includeMcp,
    includePrompts,
    includeProviders,
    includeSkills,
    loadStatus,
    onImportSuccess,
  ]);

  const handleConfirmSync = useCallback(async () => {
    setConfirmSyncOpen(false);
    if (!anyCategorySelected) {
      toast.warning("请至少勾选一项要同步的配置类型");
      return;
    }
    setSyncing(true);
    setLastFeedback(null);
    try {
      const res = await ccSwitchInteropApi.syncToCcSwitch({
        conflictMode,
        includeProviders,
        includeMcp,
        includePrompts,
        includeSkills,
      });
      const backupNote = res.backupPath
        ? `已先备份原版数据库至 ${res.backupPath}；`
        : res.createdTargetDb
          ? "已初始化原版 CC Switch 数据库；"
          : "";
      const detail = `${backupNote}${summarizeTransfer(res)}。原版中已有的其他配置均已保留。`;
      setLastFeedback({
        kind: "success",
        title: "已同步配置到原版 CC Switch",
        detail,
      });
      toast.success("同步到原版 CC Switch 完成", {
        description: detail,
        closeButton: true,
      });
      await loadStatus();
    } catch (err) {
      const message = extractErrorMessage(err);
      setLastFeedback({
        kind: "error",
        title: "同步到原版 CC Switch 未执行",
        detail: message,
      });
      toast.error("同步到原版 CC Switch 失败", {
        description: message,
        closeButton: true,
      });
    } finally {
      setSyncing(false);
    }
  }, [
    anyCategorySelected,
    conflictMode,
    includeMcp,
    includePrompts,
    includeProviders,
    includeSkills,
    loadStatus,
  ]);

  const legacySummary = status?.legacySummary;
  const appEntries = legacySummary
    ? Object.entries(legacySummary.providersByApp).sort((a, b) => b[1] - a[1])
    : [];
  const appsDetail =
    appEntries.length > 0
      ? ` (${appEntries
          .slice(0, 4)
          .map(([app, n]) => `${app} ${n}`)
          .join(", ")}${appEntries.length > 4 ? " ..." : ""})`
      : "";

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            <h3 className="text-base font-semibold text-fg-1">
              {t("settings.ccSwitchInterop.title")}
            </h3>
          </div>
          <p className="text-sm text-fg-2">
            {t("settings.ccSwitchInterop.description")}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="compact"
          onClick={() => void loadStatus()}
          disabled={loading || importing || syncing}
        >
          <RefreshCw
            className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
          />
          {t("settings.ccSwitchInterop.refresh")}
        </Button>
      </div>

      <div className="space-y-3 rounded-lg border border-border bg-subtle p-4 text-sm">
        {loading && !status ? (
          <div className="flex items-center gap-2 text-fg-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("settings.ccSwitchInterop.detecting")}
          </div>
        ) : status ? (
          <>
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="rounded-md border border-border/70 bg-surface px-3 py-2">
                <div className="text-xs text-fg-2">
                  {t("settings.ccSwitchInterop.currentDirLabel")}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-xs text-fg-1"
                  title={status.currentDataDir}
                >
                  {status.currentDataDir}
                </div>
                <div className="mt-1 text-xs text-fg-2">
                  {t("settings.ccSwitchInterop.currentDirMeta", {
                    version: status.supportedSchemaVersion,
                    providers: status.localSummary.totalProviders,
                    mcp: status.localSummary.mcpServers,
                    prompts: status.localSummary.prompts,
                    skills: status.localSummary.skills,
                  })}
                </div>
              </div>
              <div className="rounded-md border border-border/70 bg-surface px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-fg-2">
                    {t("settings.ccSwitchInterop.legacyDirLabel")}
                  </span>
                  {status.isSameDir ? (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                      {t("settings.ccSwitchInterop.sameDirBadge")}
                    </span>
                  ) : status.legacyDbExists ? (
                    status.legacyIsNewer ? (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                        {t("settings.ccSwitchInterop.newerBadge", {
                          legacy: status.legacySchemaVersion,
                          supported: status.supportedSchemaVersion,
                        })}
                      </span>
                    ) : (
                      <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                        {t("settings.ccSwitchInterop.detectedBadge", {
                          version: status.legacySchemaVersion ?? "?",
                        })}
                      </span>
                    )
                  ) : (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-fg-2">
                      {t("settings.ccSwitchInterop.notDetectedBadge")}
                    </span>
                  )}
                </div>
                <div
                  className="mt-0.5 truncate font-mono text-xs text-fg-1"
                  title={status.legacyDbPath}
                >
                  {status.legacyDir}
                </div>
                {legacySummary ? (
                  <div className="mt-1 text-xs text-fg-2">
                    {t("settings.ccSwitchInterop.legacySummary", {
                      providers: legacySummary.totalProviders,
                      apps: appsDetail,
                      mcp: legacySummary.mcpServers,
                      prompts: legacySummary.prompts,
                      skills: legacySummary.skills,
                    })}
                  </div>
                ) : status.readError ? (
                  <div className="mt-1 text-xs text-danger-text">
                    {status.readError}
                  </div>
                ) : (
                  <div className="mt-1 text-xs text-fg-2">
                    {t("settings.ccSwitchInterop.notDetectedHint")}
                  </div>
                )}
              </div>
            </div>

            {status.legacyIsNewer && (
              <div className="flex items-start gap-2.5 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-800 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <span className="font-semibold">
                    {t("settings.ccSwitchInterop.versionGuardTitle")}
                  </span>
                  {t("settings.ccSwitchInterop.versionGuardBody", {
                    legacy: status.legacySchemaVersion,
                    supported: status.supportedSchemaVersion,
                  })}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-medium text-fg-1">
                  {t("settings.ccSwitchInterop.conflictModeLabel")}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-1">
                  <input
                    type="radio"
                    name="cc-switch-conflict-mode"
                    checked={conflictMode === "skip_existing"}
                    onChange={() => setConflictMode("skip_existing")}
                  />
                  {t("settings.ccSwitchInterop.conflictSkip")}
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-2">
                  <input
                    type="radio"
                    name="cc-switch-conflict-mode"
                    checked={conflictMode === "overwrite"}
                    onChange={() => setConflictMode("overwrite")}
                  />
                  {t("settings.ccSwitchInterop.conflictOverwrite")}
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-medium text-fg-1">
                  {t("settings.ccSwitchInterop.scopeLabel")}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-1">
                  <input
                    type="checkbox"
                    checked={includeProviders}
                    onChange={(e) => setIncludeProviders(e.target.checked)}
                  />
                  {t("settings.ccSwitchInterop.scopeProviders")}
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-1">
                  <input
                    type="checkbox"
                    checked={includeMcp}
                    onChange={(e) => setIncludeMcp(e.target.checked)}
                  />
                  {t("settings.ccSwitchInterop.scopeMcp")}
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-1">
                  <input
                    type="checkbox"
                    checked={includePrompts}
                    onChange={(e) => setIncludePrompts(e.target.checked)}
                  />
                  {t("settings.ccSwitchInterop.scopePrompts")}
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-fg-1">
                  <input
                    type="checkbox"
                    checked={includeSkills}
                    onChange={(e) => setIncludeSkills(e.target.checked)}
                  />
                  {t("settings.ccSwitchInterop.scopeSkills")}
                </label>
              </div>
            </div>

            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              <Button
                type="button"
                variant="solid"
                className="h-auto py-2.5"
                disabled={
                  !status.canImport ||
                  !anyCategorySelected ||
                  importing ||
                  syncing
                }
                onClick={() => void handleImport()}
              >
                {importing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowDownToLine className="h-4 w-4" />
                )}
                <span>
                  {importing
                    ? t("settings.ccSwitchInterop.importingButton")
                    : t("settings.ccSwitchInterop.importButton")}
                </span>
              </Button>

              <Button
                type="button"
                variant="outline"
                className="h-auto py-2.5"
                disabled={
                  !status.canSyncBack ||
                  !anyCategorySelected ||
                  importing ||
                  syncing
                }
                onClick={() => setConfirmSyncOpen(true)}
              >
                {syncing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowUpFromLine className="h-4 w-4" />
                )}
                <span>
                  {syncing
                    ? t("settings.ccSwitchInterop.syncingButton")
                    : t("settings.ccSwitchInterop.syncButton")}
                </span>
              </Button>
            </div>
          </>
        ) : null}

        {lastFeedback && (
          <div
            className={`flex items-start gap-2.5 rounded-md border p-3 text-xs leading-relaxed ${
              lastFeedback.kind === "success"
                ? "border-emerald-500/30 bg-success-soft text-success-text"
                : "border-danger/30 bg-danger-soft text-danger-text"
            }`}
          >
            {lastFeedback.kind === "success" ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            )}
            <div className="space-y-0.5">
              <div className="font-semibold">{lastFeedback.title}</div>
              <div className="break-all">{lastFeedback.detail}</div>
            </div>
          </div>
        )}
      </div>

      <Dialog open={confirmSyncOpen} onOpenChange={setConfirmSyncOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Database className="h-4 w-4" />
              {t("settings.ccSwitchInterop.confirmSyncTitle")}
            </DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2 pt-2 text-left text-sm leading-relaxed text-fg-2">
                <p>
                  {t("settings.ccSwitchInterop.confirmSyncIntro", {
                    dir: status?.legacyDir ?? "~/.cc-switch",
                  })}
                </p>
                <ul className="list-disc space-y-1 pl-5 text-xs text-fg-2">
                  <li>{t("settings.ccSwitchInterop.confirmSyncRuleExit")}</li>
                  <li>{t("settings.ccSwitchInterop.confirmSyncRuleBackup")}</li>
                  <li>{t("settings.ccSwitchInterop.confirmSyncRuleMerge")}</li>
                </ul>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmSyncOpen(false)}
            >
              {t("settings.ccSwitchInterop.cancel")}
            </Button>
            <Button
              type="button"
              variant="solid"
              onClick={() => void handleConfirmSync()}
            >
              {t("settings.ccSwitchInterop.confirmSyncAction")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
