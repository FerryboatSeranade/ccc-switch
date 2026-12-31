import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { Download, ExternalLink, Loader2, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useUpdate } from "@/contexts/UpdateContext";
import { settingsApi } from "@/lib/api";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";

// 点了「稍后」的版本记在本机（用于已后台下好的安装提示）：同一版本不再弹，侧栏红点、关于页按钮和托盘菜单里仍能安装
const DISMISSED_KEY = "ccswitch:autoUpdate:promptDismissedVersion";
// 提示挂着时多久重取一次路由状态（本机 IPC，开销可忽略）
const ROUTING_REFRESH_MS = 5000;
const RELEASES_BASE_URL =
  "https://github.com/FerryboatSeranade/ccc-switch/releases";

function readDismissed(): string | null {
  try {
    return localStorage.getItem(DISMISSED_KEY);
  } catch {
    return null;
  }
}

interface DownloadProgressPayload {
  downloaded: number;
  total: number | null;
}

/**
 * 主界面右下角非阻断更新提示卡片：
 * 1. 若后台自动更新已下好安装包（`readyUpdate`），询问是否立即安装并重启；
 * 2. 若启动静默检查发现了新版本（`hasUpdate && updateInfo`）且未被跳过或本次暂缓，
 *    主动提示版本号与更新摘要，提供「立即更新」「打开发布页 / 备用下载」「稍后提醒」「跳过此版本」。
 */
export function AutoUpdatePrompt() {
  const { t } = useTranslation();
  const {
    hasUpdate,
    updateInfo,
    isDismissed,
    dismissUpdate,
    isDismissedForSession,
    dismissForSession,
    isPortable,
    readyUpdate,
    routingInUse,
    refreshAutoUpdate,
    resetDismiss,
  } = useUpdate();
  const [dismissedVersion, setDismissedVersion] = useState(readDismissed);
  const [installing, setInstalling] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState<number | null>(null);

  const readyVersion = readyUpdate?.version;
  const showReadyPrompt = !!readyVersion && dismissedVersion !== readyVersion;
  const availableVersion = updateInfo?.availableVersion;
  const showAvailablePrompt =
    !showReadyPrompt &&
    Boolean(hasUpdate && availableVersion) &&
    !isDismissed &&
    !isDismissedForSession;
  const visible = showReadyPrompt || showAvailablePrompt;

  // 显示已就绪提示期间定时重取状态：用户可能在提示挂着时才开路由，「请求会中断」的警告要跟上
  useEffect(() => {
    if (!showReadyPrompt) return;
    void refreshAutoUpdate();
    const timer = window.setInterval(
      () => void refreshAutoUpdate(),
      ROUTING_REFRESH_MS,
    );
    return () => window.clearInterval(timer);
  }, [showReadyPrompt, refreshAutoUpdate]);

  // 安装期间监听后端下载进度
  useEffect(() => {
    if (!installing) {
      setDownloadPercent(null);
      return;
    }
    let unlisten: (() => void) | undefined;
    let disposed = false;
    listen<DownloadProgressPayload>("update-download-progress", (event) => {
      const { downloaded, total } = event.payload ?? {
        downloaded: 0,
        total: null,
      };
      if (total && total > 0) {
        setDownloadPercent(
          Math.min(100, Math.round((downloaded / total) * 100)),
        );
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [installing]);

  const handleLaterReady = useCallback(() => {
    if (!readyVersion) return;
    setDismissedVersion(readyVersion);
    try {
      localStorage.setItem(DISMISSED_KEY, readyVersion);
    } catch {
      // 存不下就只在本次运行里不再弹
    }
  }, [readyVersion]);

  const handleOpenReleasePage = useCallback(async () => {
    const version = availableVersion ?? readyVersion ?? "";
    const tag = version
      ? version.startsWith("v")
        ? version
        : `v${version}`
      : "";
    const url =
      updateInfo?.downloadUrl ||
      (tag ? `${RELEASES_BASE_URL}/tag/${tag}` : RELEASES_BASE_URL);
    try {
      await settingsApi.openExternal(url);
    } catch (error) {
      console.error("[AutoUpdatePrompt] Failed to open release page", error);
      toast.error(t("settings.openReleaseNotesFailed"));
    }
  }, [availableVersion, readyVersion, t, updateInfo?.downloadUrl]);

  const handleInstall = useCallback(async () => {
    const targetVersion = availableVersion ?? readyVersion ?? "";
    if (isPortable && !showReadyPrompt) {
      try {
        await settingsApi.openPortableUpdateDownload(targetVersion);
      } catch (error) {
        console.error("[AutoUpdatePrompt] Portable update failed", error);
        await handleOpenReleasePage();
      }
      return;
    }

    setInstalling(true);
    try {
      resetDismiss();
      const installed = await settingsApi.installUpdateAndRestart();
      if (!installed) {
        // 服务器上已经没有更新了（版本被撤回）：后端不再报这个包，提示随之收起
        setInstalling(false);
        await refreshAutoUpdate();
      }
    } catch (error) {
      console.error("[AutoUpdatePrompt] Install failed", error);
      toast.error(t("autoUpdate.installFailed"), {
        description: extractErrorMessage(error) || undefined,
        closeButton: true,
      });
      setInstalling(false);
    }
  }, [
    availableVersion,
    handleOpenReleasePage,
    isPortable,
    readyVersion,
    refreshAutoUpdate,
    resetDismiss,
    showReadyPrompt,
    t,
  ]);

  if (!visible) return null;

  if (showReadyPrompt && readyVersion) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="absolute bottom-4 end-4 z-30 w-[264px] max-w-[calc(100%-2rem)] rounded-panel border border-border bg-surface px-3 pb-3 pt-2 shadow-v7-lg duration-200 animate-in fade-in slide-in-from-bottom-2"
      >
        {/* 图标放进标题行，文字和按钮共用卡片的左右内边距：两个按钮等宽铺满，左右两边都对齐 */}
        <div className="flex flex-col gap-0.5">
          <p className="flex items-center gap-1.5 text-body font-medium text-fg-1">
            <Download className="h-3.5 w-3.5 shrink-0 text-action-text" />
            {t("autoUpdate.readyTitle", { version: readyVersion })}
          </p>
          {/* 缩进 = 图标宽 14px + 间距 6px，和标题文字左对齐 */}
          <p className="ps-5 text-caption text-fg-2">
            {routingInUse
              ? t("autoUpdate.readyBodyRouting")
              : t("autoUpdate.readyBody")}
          </p>
          <div className="grid grid-cols-2 gap-1.5 pt-2">
            <Button
              type="button"
              variant="neutral"
              size="compact"
              onClick={handleLaterReady}
              disabled={installing}
            >
              {t("autoUpdate.later")}
            </Button>
            <Button
              type="button"
              variant="solid"
              size="compact"
              onClick={() => void handleInstall()}
              disabled={installing}
            >
              {installing ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {t("settings.updating")}
                </>
              ) : (
                t("autoUpdate.installNow")
              )}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const currentVersion = updateInfo?.currentVersion;
  const versionSummary = currentVersion
    ? `v${currentVersion} → v${availableVersion}`
    : `v${availableVersion}`;

  return (
    <div
      role="status"
      aria-live="polite"
      className="absolute bottom-4 end-4 z-30 w-[328px] max-w-[calc(100%-2rem)] rounded-panel border border-border bg-surface p-3.5 shadow-v7-lg duration-200 animate-in fade-in slide-in-from-bottom-2"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-body font-medium text-fg-1">
          <Sparkles className="h-4 w-4 shrink-0 text-action-text" />
          <span className="truncate">
            {t("autoUpdate.availableTitle", { version: availableVersion })}
          </span>
        </div>
        <button
          type="button"
          onClick={dismissForSession}
          disabled={installing}
          aria-label={t("autoUpdate.remindLater")}
          title={t("autoUpdate.remindLater")}
          className="rounded p-0.5 text-fg-3 transition-colors hover:bg-subtle hover:text-fg-1 disabled:opacity-50"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <p className="mt-1 ps-5.5 text-caption font-medium tabular-nums text-fg-2">
        {versionSummary}
      </p>

      {updateInfo?.notes && (
        <p className="mt-1.5 line-clamp-3 whitespace-pre-line ps-5.5 text-caption text-fg-2">
          {updateInfo.notes}
        </p>
      )}

      {installing && (
        <div className="mt-2 ps-5.5">
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
            <div
              className="h-full bg-action transition-all duration-200"
              style={{ width: `${downloadPercent ?? 35}%` }}
            />
          </div>
          <p className="mt-1 text-[11px] tabular-nums text-fg-3">
            {downloadPercent !== null
              ? t("autoUpdate.downloadingPercent", { percent: downloadPercent })
              : t("settings.updating")}
          </p>
        </div>
      )}

      <div className="mt-3 flex flex-col gap-1.5">
        <div className="grid grid-cols-2 gap-1.5">
          <Button
            type="button"
            variant="solid"
            size="compact"
            onClick={() => void handleInstall()}
            disabled={installing}
          >
            {installing ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t("settings.updating")}
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5" />
                {t("autoUpdate.updateNow")}
              </>
            )}
          </Button>
          <Button
            type="button"
            variant="neutral"
            size="compact"
            onClick={() => void handleOpenReleasePage()}
            disabled={installing}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("autoUpdate.openReleasePage")}
          </Button>
        </div>
        <div className="flex items-center justify-between pt-0.5 text-caption">
          <button
            type="button"
            onClick={dismissForSession}
            disabled={installing}
            className="text-fg-2 transition-colors hover:text-fg-1 disabled:opacity-50"
          >
            {t("autoUpdate.remindLater")}
          </button>
          <button
            type="button"
            onClick={dismissUpdate}
            disabled={installing}
            className="text-fg-3 transition-colors hover:text-fg-1 disabled:opacity-50"
          >
            {t("autoUpdate.skipVersion")}
          </button>
        </div>
      </div>
    </div>
  );
}
