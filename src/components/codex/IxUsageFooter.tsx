import { settingsApi } from "@/lib/api/settings";
import { providersApi } from "@/lib/api/providers";
import React from "react";
import {
  RefreshCw,
  AlertCircle,
  AlertTriangle,
  Clock,
  Copy,
  ExternalLink,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "@/lib/toast";
import { type AppId } from "@/lib/api";
import { useUsageQuery } from "@/lib/query/queries";
import { UsageData, Provider } from "@/types";
import { copyText } from "@/lib/clipboard";
import { extractCodexExperimentalBearerToken } from "@/utils/codexConfigUtils";
import { appHas } from "@/config/appSpecs";
const isAdditiveAppId = (app: AppId) => appHas(app, "additive");

interface UsageFooterProps {
  provider: Provider;
  providerId: string;
  appId: AppId;
  usageEnabled: boolean; // 是否启用了用量查询
  isCurrent?: boolean; // 是否为当前激活的供应商
  isInConfig?: boolean; // OpenCode: 是否已添加到配置
  inline?: boolean; // 是否内联显示（在按钮左侧）
}

interface IxRateLimitWindow {
  window: string;
  limit: number;
  used: number;
  remaining: number;
  windowStart?: string | null;
  resetsAt?: string | null;
}

interface IxGogoaiUsageMeta {
  type: "ix_gogoai_usage";
  keyName?: string;
  maskedKey?: string;
  group?: string;
  multiplier?: string | number;
  todayUsd?: number;
  last30Usd?: number;
  allTimeUsd?: number;
  hasRateLimit?: boolean;
  rateLimits?: IxRateLimitWindow[];
  quotaLabel?: string;
  quotaUsed?: number;
  quotaLimit?: number;
  quotaRemaining?: number;
  quotaUnit?: string;
  totalQuota?: number;
  totalUsed?: number;
  totalRemaining?: number;
  extraQuota?: number;
  extraUsed?: number;
  extraRemaining?: number;
  quotaWindowStart?: string | null;
  resetsAt?: string | null;
  expiresAt?: string;
  status?: string;
  daysUntilExpiry?: number | null;
  mode?: string;
  createdAt?: string;
  updatedAt?: string;
  startDate?: string;
  endDate?: string;
  timezone?: string;
}

/** UsageData → QuotaTier 转换（Token Plan 使用） */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseIxGogoaiMeta(dataList: UsageData[]): IxGogoaiUsageMeta | null {
  for (const data of dataList) {
    if (!data.extra || !data.extra.startsWith("{")) continue;

    try {
      const parsed = JSON.parse(data.extra) as Partial<IxGogoaiUsageMeta>;
      if (parsed.type === "ix_gogoai_usage") {
        return parsed as IxGogoaiUsageMeta;
      }
    } catch {
      // Ignore non-IX JSON extras.
    }
  }

  return null;
}

function formatUsd(value: number | undefined, digits = 2): string {
  if (!isFiniteNumber(value)) return "-";
  return `$${value.toFixed(digits)}`;
}

function normalizeIxQuotaUnit(value: unknown): string {
  if (typeof value !== "string") return "USD";

  const unit = value.trim();
  const lowerUnit = unit.toLowerCase();
  if (!unit || unit === "次" || unit === "美元" || unit === "$" || lowerUnit === "usd") {
    return "USD";
  }

  return unit;
}

function formatQuotaAmount(value: number, unit: string): string {
  return unit === "USD" ? value.toFixed(2) : value.toFixed(0);
}

function formatOptionalQuotaAmount(
  value: number | undefined,
  unit: string,
): string {
  if (!isFiniteNumber(value)) return "-";
  return formatQuotaAmount(value, unit);
}

function meaningfulIxDisplayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return undefined;

  return trimmed;
}

function formatDateTime(value: string | undefined): string {
  if (!value) return "-";

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function formatResetCountdown(value: string | null | undefined): string {
  if (!value) return "-";

  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return value;

  const diffMs = timestamp - Date.now();
  if (diffMs <= 0) return "已重置";

  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));

  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `${days}d ${hours % 24}h`;
  }
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function quotaBarColor(percent: number): string {
  if (percent >= 90) return "bg-red-500";
  if (percent >= 70) return "bg-orange-500";
  return "bg-emerald-500";
}

function maskApiKey(value: string | undefined): string {
  if (!value) return "sk-...";
  if (value.length <= 12) return value;
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function resolveProviderApiKey(provider: Provider): string {
  const config = provider.settingsConfig ?? {};
  const candidates = [
    config.auth?.OPENAI_API_KEY,
    config.env?.OPENAI_API_KEY,
    config.apiKey,
    config.api_key,
    extractCodexExperimentalBearerToken(
      typeof config.config === "string" ? config.config : "",
    ),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return "";
}

function UsageLookup({provider}: {provider: Provider}) {
  const key = resolveProviderApiKey(provider);
  if (!key) return null;
  return (
    <button
      type="button"
      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-blue-600 px-2 py-1 text-xs font-medium text-white transition-colors hover:bg-blue-700 focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
      title="在 Code Gateway 查询此 Key 的用量明细"
      onClick={async (event) => {
        event.stopPropagation();
        try {
          const url = new URL("https://code.gogoais.com/usage/lookup");
          url.hash = new URLSearchParams({ apikey: key }).toString();
          await settingsApi.openExternal(url.href);
        } catch {
          toast.error("无法打开用量明细，请稍后重试");
        }
      }}
    >
      查看明细 <ExternalLink size={13} />
    </button>
  );
}

const UsageFooter: React.FC<UsageFooterProps> = ({
  provider,
  providerId,
  appId,
  usageEnabled,
  isCurrent = true,
  isInConfig = false,
  inline = false,
}) => {
  const { t } = useTranslation();

  // 统一的用量查询（自动查询仅对当前激活的供应商启用）
  // 累加模式：使用 isInConfig 代替 isCurrent
  const shouldAutoQuery = isAdditiveAppId(appId) ? isInConfig : isCurrent;
  const autoQueryInterval = shouldAutoQuery
    ? provider.meta?.usage_script?.autoQueryInterval || 0
    : 0;

  const {
    data: usage,
    isFetching: loading,
    isError,
    lastQueriedAt,
    refetch,
  } = useUsageQuery(providerId, appId, {
    enabled: usageEnabled,
    autoQueryInterval,
  });

  // 🆕 定期更新当前时间，用于刷新相对时间显示
  const [now, setNow] = React.useState(Date.now());

  React.useEffect(() => {
    if (!lastQueriedAt) return;

    // 每30秒更新一次当前时间，触发相对时间显示的刷新
    const interval = setInterval(() => {
      setNow(Date.now());
    }, 30000); // 30秒

    return () => clearInterval(interval);
  }, [lastQueriedAt]);

  // 只在启用用量查询且有数据时显示。后端把瞬时传输失败转成了 reject：有缓存
  // 成功值时 react-query 保留 data 照常展示；首次查询就失败则 data 为空——
  // 此时（isError）仍要渲染失败态给出重试入口，否则 footer 整体消失、无从重查。
  if (!usageEnabled || (!usage && !isError)) return null;

  // 错误状态（业务失败，或无缓存成功值的 reject）
  if (!usage || !usage.success) {
    if (inline) {
      return (
        <div className="inline-flex items-center gap-2 text-xs rounded-lg border border-border-default bg-card px-3 py-2 shadow-sm">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              refetch();
            }}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-500/20 disabled:opacity-50 dark:border-sky-400/35 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
            title={t("usage.refreshUsage")}
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
            <span>{loading ? "刷新中…" : "刷新"}</span>
          </button>
          <div className="flex items-center gap-1.5 text-red-500 dark:text-red-400">
            <AlertCircle size={12} />
            <span>{t("usage.queryFailed")}</span>
          </div>
          <UsageLookup provider={provider} />
        </div>
      );
    }

    return (
      <div className="mt-3 rounded-xl border border-border-default bg-card px-4 py-3 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                refetch();
              }}
              disabled={loading}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-xs font-medium text-sky-700 transition-colors hover:bg-sky-500/20 disabled:opacity-50 dark:border-sky-400/35 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
              title={t("usage.refreshUsage")}
            >
              <RefreshCw size={12} className={loading ? "animate-spin" : ""} />
              <span>{loading ? "刷新中…" : "刷新"}</span>
            </button>
            <div className="flex items-center gap-1.5 text-red-500 dark:text-red-400">
              <AlertCircle size={14} />
              <span>{usage?.error || t("usage.queryFailed")}</span>
            </div>
          </div>

          <UsageLookup provider={provider} />
        </div>
      </div>
    );
  }

  const usageDataList = usage.data || [];

  // 无数据时不显示
  if (usageDataList.length === 0) return null;

  const ixMeta = parseIxGogoaiMeta(usageDataList);
  if (provider.meta?.providerType === "ix_gogoai" && ixMeta) {
    return (
      <IxGogoaiUsageTable
        provider={provider}
        appId={appId}
        meta={ixMeta}
        loading={loading}
        lastQueriedAt={lastQueriedAt}
        now={now}
        onRefresh={() => refetch()}
      />
    );
  }

  return null;
};

function resolveIxStatusBadge(
  meta: IxGogoaiUsageMeta,
  expiresAtMs: number | null,
  totalQuota: number | undefined,
  totalUsed: number | undefined,
  now: number,
): { label: string; className: string } {
  const raw = String(meta.status || "active").toLowerCase().trim();
  const isExpiredByTime = expiresAtMs !== null && expiresAtMs <= now;
  const isExhaustedByQuota =
    isFiniteNumber(totalQuota) &&
    totalQuota > 0 &&
    isFiniteNumber(totalUsed) &&
    totalUsed >= totalQuota;

  if (raw === "inactive" || raw === "disabled" || raw === "false") {
    return {
      label: "已停用",
      className:
        "bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300",
    };
  }
  if (raw === "expired" || isExpiredByTime) {
    return {
      label: "已过期",
      className:
        "bg-red-50 text-red-700 dark:bg-red-900/25 dark:text-red-300",
    };
  }
  if (raw === "quota_exhausted" || isExhaustedByQuota) {
    return {
      label: "额度已用尽",
      className:
        "bg-red-50 text-red-700 dark:bg-red-900/25 dark:text-red-300",
    };
  }
  return {
    label: "活跃",
    className:
      "bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400",
  };
}

function formatExpiryCountdown(
  expiresAt: string | undefined,
  daysUntilExpiry: number | null | undefined,
  now: number,
): { text: string; tone: "normal" | "warn" | "danger" } {
  if (!expiresAt) {
    return { text: "长期有效", tone: "normal" };
  }

  const ts = new Date(expiresAt).getTime();
  if (!Number.isNaN(ts)) {
    const diffMs = ts - now;
    if (diffMs <= 0) {
      return { text: "已过期", tone: "danger" };
    }
    const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const hours = Math.floor(
      (diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
    );
    if (days >= 1) {
      return {
        text: `剩余 ${days} 天`,
        tone: days <= 3 ? "warn" : "normal",
      };
    }
    return {
      text: hours > 0 ? `剩余 ${hours} 小时` : "即将到期",
      tone: "warn",
    };
  }

  if (isFiniteNumber(daysUntilExpiry)) {
    if (daysUntilExpiry <= 0) return { text: "今天到期", tone: "warn" };
    return {
      text: `剩余 ${daysUntilExpiry} 天`,
      tone: daysUntilExpiry <= 3 ? "warn" : "normal",
    };
  }

  return { text: "-", tone: "normal" };
}

const AUTO_GENERATED_IX_NAME_RE = /^codex-[a-z0-9]{6,8}$/i;

const IxGogoaiUsageTable: React.FC<{
  provider: Provider;
  appId: AppId;
  meta: IxGogoaiUsageMeta;
  loading: boolean;
  lastQueriedAt?: number | null;
  now: number;
  onRefresh: () => void;
}> = ({ provider, appId, meta, loading, lastQueriedAt, now, onRefresh }) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const syncedNameKeyRef = React.useRef<string>("");
  const apiKey = resolveProviderApiKey(provider);
  const quotaUnit = normalizeIxQuotaUnit(meta.quotaUnit);
  const liveKeyName = meaningfulIxDisplayName(meta.keyName);
  const displayName =
    liveKeyName ??
    meaningfulIxDisplayName(provider.meta?.ixKeyName) ??
    meaningfulIxDisplayName(provider.name) ??
    "IX Codex";

  // 当通过纯 sk- 导入时卡片标题只是哈希（codex-xxxxxxx），拿到服务端真实名称后自动回写卡片标题
  React.useEffect(() => {
    if (!liveKeyName) return;
    const isGenericName =
      !provider.name ||
      provider.name === "IX Codex" ||
      AUTO_GENERATED_IX_NAME_RE.test(provider.name.trim());
    const needsNameSync = isGenericName && provider.name !== liveKeyName;
    const needsMetaSync = provider.meta?.ixKeyName !== liveKeyName;
    if (!needsNameSync && !needsMetaSync) return;

    const syncKey = `${provider.id}:${liveKeyName}`;
    if (syncedNameKeyRef.current === syncKey) return;
    syncedNameKeyRef.current = syncKey;

    const updatedProvider: Provider = {
      ...provider,
      name: needsNameSync ? liveKeyName : provider.name,
      meta: {
        ...(provider.meta ?? {}),
        ixKeyName: liveKeyName,
      },
    };
    void providersApi
      .update(updatedProvider, appId, provider.id)
      .then(() =>
        queryClient.invalidateQueries({ queryKey: ["providers", appId] }),
      )
      .catch((error) => {
        console.warn("[IX] Failed to sync provider display name:", error);
      });
  }, [appId, liveKeyName, provider, queryClient]);
  const rawTotalQuota = isFiniteNumber(meta.totalQuota)
    ? meta.totalQuota
    : provider.meta?.ixTotalQuota;
  const totalQuota =
    isFiniteNumber(rawTotalQuota) && rawTotalQuota > 0
      ? rawTotalQuota
      : undefined;
  const totalUsed = isFiniteNumber(meta.totalUsed) ? meta.totalUsed : undefined;
  const totalRemaining =
    totalQuota !== undefined
      ? isFiniteNumber(meta.totalRemaining)
        ? meta.totalRemaining
        : isFiniteNumber(totalUsed)
          ? Math.max(totalQuota - totalUsed, 0)
          : undefined
      : undefined;
  const totalPercent =
    totalQuota !== undefined && totalQuota > 0 && isFiniteNumber(totalUsed)
      ? Math.min((totalUsed / totalQuota) * 100, 100)
      : 0;

  const rawExtraQuota = isFiniteNumber(meta.extraQuota)
    ? meta.extraQuota
    : provider.meta?.ixExtraQuota;
  const extraQuota =
    isFiniteNumber(rawExtraQuota) && rawExtraQuota > 0
      ? rawExtraQuota
      : undefined;
  const extraUsed =
    extraQuota !== undefined && isFiniteNumber(meta.extraUsed)
      ? meta.extraUsed
      : undefined;
  const extraRemaining =
    extraQuota !== undefined
      ? isFiniteNumber(meta.extraRemaining)
        ? meta.extraRemaining
        : isFiniteNumber(extraUsed)
          ? Math.max(extraQuota - extraUsed, 0)
          : undefined
      : undefined;

  // Backward-compatible rate limit list (supports both new `rateLimits` array and legacy cached `quotaLimit > 0`)
  const rateLimits: IxRateLimitWindow[] =
    Array.isArray(meta.rateLimits) && meta.rateLimits.length > 0
      ? meta.rateLimits.filter(
          (item) => isFiniteNumber(item.limit) && item.limit > 0,
        )
      : meta.hasRateLimit !== false &&
          isFiniteNumber(meta.quotaLimit) &&
          meta.quotaLimit > 0
        ? [
            {
              window: meta.quotaLabel || "7d",
              limit: meta.quotaLimit,
              used: isFiniteNumber(meta.quotaUsed) ? meta.quotaUsed : 0,
              remaining: isFiniteNumber(meta.quotaRemaining)
                ? meta.quotaRemaining
                : Math.max(
                    meta.quotaLimit -
                      (isFiniteNumber(meta.quotaUsed) ? meta.quotaUsed : 0),
                    0,
                  ),
              windowStart: meta.quotaWindowStart,
              resetsAt: meta.resetsAt,
            },
          ]
        : [];

  const expiresAtMs = (() => {
    if (!meta.expiresAt) return null;
    const ts = new Date(meta.expiresAt).getTime();
    return Number.isNaN(ts) ? null : ts;
  })();

  const statusBadge = resolveIxStatusBadge(
    meta,
    expiresAtMs,
    totalQuota,
    totalUsed,
    now,
  );
  const expiryCountdown = formatExpiryCountdown(
    meta.expiresAt,
    meta.daysUntilExpiry,
    now,
  );
  const isStale =
    Boolean(lastQueriedAt) && now - (lastQueriedAt ?? now) >= 30 * 60 * 1000;

  const groupLabel =
    meta.group && meta.group !== "钱包余额" ? meta.group : "codex";
  const multiplierLabel =
    meta.multiplier !== undefined &&
    meta.multiplier !== null &&
    String(meta.multiplier).trim() !== ""
      ? String(meta.multiplier).trim()
      : "";

  const copiedKeyText =
    typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : "";
  const copyApiKey = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!copiedKeyText) {
      toast.error("没有可复制的 API Key");
      return;
    }

    try {
      await copyText(copiedKeyText);
      toast.success("API Key 已复制");
    } catch (error) {
      console.warn("[IX] Failed to copy API key:", error);
      toast.error("复制 API Key 失败");
    }
  };

  const topAlert: { tone: "danger" | "warn"; message: string } | null = (() => {
    if (statusBadge.label === "已停用") {
      return {
        tone: "danger",
        message: "当前 Key 已停用，请联系管理员或更换可用 Key。",
      };
    }
    if (statusBadge.label === "已过期") {
      return {
        tone: "danger",
        message: "当前 Key 已过期，请联系续费后点击「刷新」确认生效。",
      };
    }
    if (statusBadge.label === "额度已用尽") {
      return {
        tone: "danger",
        message: "当前 Key 总额度已用尽，请联系续费或加额后点击「刷新」。",
      };
    }
    const lowQuota =
      totalQuota !== undefined &&
      totalQuota > 0 &&
      totalRemaining !== undefined &&
      totalRemaining / totalQuota < 0.1;
    const nearExpiry =
      expiresAtMs !== null &&
      expiresAtMs > now &&
      expiresAtMs - now <= 3 * 24 * 60 * 60 * 1000;
    if (lowQuota && nearExpiry) {
      return {
        tone: "warn",
        message: `剩余额度不足 10%（剩 ${formatQuotaAmount(totalRemaining!, quotaUnit)} ${quotaUnit}）且即将到期（${expiryCountdown.text}），建议尽快续费。`,
      };
    }
    if (lowQuota) {
      return {
        tone: "warn",
        message: `剩余额度不足 10%（剩 ${formatQuotaAmount(totalRemaining!, quotaUnit)} / ${formatQuotaAmount(totalQuota!, quotaUnit)} ${quotaUnit}），建议提前续费以免中断。`,
      };
    }
    if (nearExpiry) {
      return {
        tone: "warn",
        message: `距离到期不足 3 天（${expiryCountdown.text}），建议提前续费以免影响使用。`,
      };
    }
    return null;
  })();

  return (
    <div className="mt-3 space-y-2.5 text-xs">
      {topAlert && (
        <div
          role="alert"
          className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs font-medium ${
            topAlert.tone === "danger"
              ? "border-red-500/35 bg-red-500/10 text-red-700 dark:border-red-400/30 dark:bg-red-900/20 dark:text-red-300"
              : "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:border-amber-400/30 dark:bg-amber-900/20 dark:text-amber-300"
          }`}
        >
          {topAlert.tone === "danger" ? (
            <AlertCircle size={14} className="shrink-0" />
          ) : (
            <AlertTriangle size={14} className="shrink-0" />
          )}
          <span>{topAlert.message}</span>
        </div>
      )}

      {/* 顶部工具栏：刷新按钮与刷新时间固定在最左侧，醒目易发现 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onRefresh();
            }}
            disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-xs font-medium text-sky-700 shadow-xs transition-colors hover:bg-sky-500/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/40 disabled:opacity-60 dark:border-sky-400/35 dark:bg-sky-500/15 dark:text-sky-300 dark:hover:bg-sky-500/25"
            title={t("usage.refreshUsage", { defaultValue: "刷新最新用量与状态" })}
          >
            <RefreshCw size={13} className={loading ? "animate-spin" : ""} />
            <span>{loading ? "刷新中…" : "刷新"}</span>
          </button>

          {lastQueriedAt && (
            <span
              className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] tabular-nums ${
                isStale
                  ? "bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : "text-muted-foreground"
              }`}
              title={`上次更新：${new Date(lastQueriedAt).toLocaleString("zh-CN", { hour12: false })}`}
            >
              <Clock size={11} />
              <span>
                {formatRelativeTime(lastQueriedAt, now, t)}
                {isStale ? " · 建议刷新" : ""}
              </span>
            </span>
          )}

          <UsageLookup provider={provider} />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex max-w-[180px] items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400">
            <span className="truncate">{groupLabel}</span>
            {multiplierLabel && (
              <span className="rounded bg-black/10 px-1 py-0.2 text-[10px] dark:bg-white/10">
                {multiplierLabel}
              </span>
            )}
          </span>
          <span
            className={`inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium ${statusBadge.className}`}
          >
            {statusBadge.label}
          </span>
        </div>
      </div>

      {/* Key 身份行：名称 + 脱敏 Key + 复制按钮 */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-default/70 bg-muted/30 px-3 py-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-[11px] text-muted-foreground">名称</span>
          <span
            className="max-w-[220px] truncate font-medium text-foreground"
            title={displayName}
          >
            {displayName}
          </span>
          <span className="text-border-default">|</span>
          <div className="flex min-w-0 items-center gap-1">
            <code
              className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground"
              title={maskApiKey(copiedKeyText) || meta.maskedKey || "sk-..."}
            >
              {maskApiKey(copiedKeyText) || meta.maskedKey || "sk-..."}
            </code>
            <button
              type="button"
              onClick={copyApiKey}
              disabled={!copiedKeyText}
              className="rounded p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
              title={copiedKeyText ? "复制完整 API Key" : "没有可复制的 API Key"}
              aria-label={
                copiedKeyText ? "复制完整 API Key" : "没有可复制的 API Key"
              }
            >
              <Copy size={12} />
            </button>
          </div>
        </div>
        {(meta.startDate || meta.endDate) && (
          <span className="text-[10px] tabular-nums text-muted-foreground">
            统计区间 {meta.startDate || "-"} ~ {meta.endDate || "-"}
          </span>
        )}
      </div>

      {/* 4 格自适应概览卡：无横向滚动条、无字段截断 */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {/* 1. 消耗统计 */}
        <div className="rounded-lg border border-border-default/70 bg-card/60 px-3 py-2">
          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
            消耗统计
          </div>
          <div className="space-y-0.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">今日</span>
              <span className="tabular-nums font-medium text-foreground">
                {formatUsd(meta.todayUsd, 4)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">近30天</span>
              <span className="tabular-nums font-medium text-foreground">
                {formatUsd(meta.last30Usd, 4)}
              </span>
            </div>
            {isFiniteNumber(meta.allTimeUsd) &&
              isFiniteNumber(meta.last30Usd) &&
              Math.abs(meta.allTimeUsd - meta.last30Usd) >= 0.0001 && (
                <div className="flex items-center justify-between gap-2 text-[10px] text-muted-foreground">
                  <span>累计</span>
                  <span className="tabular-nums">
                    {formatUsd(meta.allTimeUsd, 4)}
                  </span>
                </div>
              )}
          </div>
        </div>

        {/* 2. 总额度 / 额外额度 */}
        <div className="rounded-lg border border-border-default/70 bg-card/60 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              总额度
            </span>
            {totalQuota !== undefined ? (
              <span className="tabular-nums font-medium text-foreground">
                {formatOptionalQuotaAmount(totalUsed, quotaUnit)}/
                {formatQuotaAmount(totalQuota, quotaUnit)} {quotaUnit}
              </span>
            ) : (
              <span className="font-medium text-emerald-700 dark:text-emerald-400">
                不限
              </span>
            )}
          </div>
          {totalQuota !== undefined ? (
            <div className="space-y-1">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={`h-full rounded-full transition-all ${quotaBarColor(totalPercent)}`}
                  style={{ width: `${totalPercent}%` }}
                />
              </div>
              <div className="tabular-nums text-[11px] text-muted-foreground">
                剩余{" "}
                <span className="font-medium text-foreground">
                  {formatOptionalQuotaAmount(totalRemaining, quotaUnit)}{" "}
                  {quotaUnit}
                </span>
              </div>
            </div>
          ) : (
            <div className="tabular-nums text-[11px] text-muted-foreground">
              累计已用{" "}
              {formatUsd(totalUsed ?? meta.allTimeUsd ?? meta.last30Usd, 4)}
            </div>
          )}
          {extraQuota !== undefined && (
            <div className="mt-1.5 border-t border-border-default/50 pt-1 text-[10px] text-muted-foreground">
              <div className="flex items-center justify-between gap-2">
                <span>额外额度</span>
                <span className="tabular-nums text-foreground">
                  {formatOptionalQuotaAmount(extraUsed, quotaUnit)}/
                  {formatQuotaAmount(extraQuota, quotaUnit)} {quotaUnit}
                </span>
              </div>
              <div className="tabular-nums">
                剩余 {formatOptionalQuotaAmount(extraRemaining, quotaUnit)}{" "}
                {quotaUnit}
              </div>
            </div>
          )}
        </div>

        {/* 3. 周期限速（原 7d 限额） */}
        <div className="rounded-lg border border-border-default/70 bg-card/60 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              周期限速
            </span>
            {rateLimits.length === 0 && (
              <span className="font-medium text-emerald-700 dark:text-emerald-400">
                不限
              </span>
            )}
          </div>
          {rateLimits.length > 0 ? (
            <div className="space-y-1.5">
              {rateLimits.map((rl) => {
                const rlPercent =
                  rl.limit > 0 ? Math.min((rl.used / rl.limit) * 100, 100) : 0;
                return (
                  <div key={rl.window} className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{rl.window}</span>
                      <span className="tabular-nums font-medium text-foreground">
                        {formatQuotaAmount(rl.used, quotaUnit)}/
                        {formatQuotaAmount(rl.limit, quotaUnit)} {quotaUnit}
                      </span>
                    </div>
                    <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full transition-all ${quotaBarColor(rlPercent)}`}
                        style={{ width: `${rlPercent}%` }}
                      />
                    </div>
                    <div className="tabular-nums text-[10px] text-muted-foreground">
                      剩余 {formatQuotaAmount(rl.remaining, quotaUnit)}{" "}
                      {quotaUnit}
                      {rl.resetsAt
                        ? ` · ⟳ ${formatResetCountdown(rl.resetsAt)}`
                        : ""}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="text-[11px] text-muted-foreground">
              无 5h / 1d / 7d 周期限制
            </div>
          )}
        </div>

        {/* 4. 有效期与到期剩余 */}
        <div className="rounded-lg border border-border-default/70 bg-card/60 px-3 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              有效期
            </span>
            <span
              className={`tabular-nums font-medium ${
                expiryCountdown.tone === "danger"
                  ? "text-red-600 dark:text-red-400"
                  : expiryCountdown.tone === "warn"
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-foreground"
              }`}
            >
              {expiryCountdown.text}
            </span>
          </div>
          <div
            className="truncate tabular-nums text-[11px] text-muted-foreground"
            title={meta.expiresAt ? formatDateTime(meta.expiresAt) : "不设到期时间"}
          >
            {meta.expiresAt ? formatDateTime(meta.expiresAt) : "不设到期时间"}
          </div>
        </div>
      </div>
    </div>
  );
};

// 格式化相对时间
function formatRelativeTime(
  timestamp: number,
  now: number,
  t: (key: string, options?: { count?: number }) => string,
): string {
  const diff = Math.floor((now - timestamp) / 1000); // 秒

  if (diff < 60) {
    return t("usage.justNow");
  } else if (diff < 3600) {
    const minutes = Math.floor(diff / 60);
    return t("usage.minutesAgo", { count: minutes });
  } else if (diff < 86400) {
    const hours = Math.floor(diff / 3600);
    return t("usage.hoursAgo", { count: hours });
  } else {
    const days = Math.floor(diff / 86400);
    return t("usage.daysAgo", { count: days });
  }
}

export default UsageFooter;
