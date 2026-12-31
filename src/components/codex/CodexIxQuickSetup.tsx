import { queryClient } from "@/lib/query/queryClient";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import { useRef, useId } from "react";
import { ChevronDown } from "lucide-react";
import { createPortal } from "react-dom";
import {
  Select,
  SelectTrigger,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { ask } from "@tauri-apps/plugin-dialog";
import { fetchModelsForConfig } from "@/lib/api/model-fetch";
import { parse, stringify } from "smol-toml";
import { vscodeApi } from "@/lib/api/vscode";
import ixCodexTemplate from "@/config/ixCodex.toml?raw";
import { useCallback, useEffect, useState } from "react";
import { Activity, Eye, EyeOff, KeyRound, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PageTabs } from "@/components/ui/page-tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { codexGogoaisApi } from "@/lib/api/codexGogoais";
import { providersApi } from "@/lib/api/providers";
import { createUsageScript, type Provider } from "@/types";
import { TEMPLATE_TYPES } from "@/config/constants";
import {
  extractCodexBaseUrl,
  extractCodexExperimentalBearerToken,
} from "@/utils/codexConfigUtils";

const IX_CODE_BASE_URL = "https://code.gogoais.com";
const IX_KEY_ENDPOINT = "https://x-api.gogoais.com/api/public/codex-key";
const IX_CREDENTIALS_STORAGE_KEY = "codexSwitch:ixCredentials";
const IX_DEFAULT_PASSWORD = "123456";

type IxSavedCredentials = {
  account: string;
  password: string;
};

type IxProviderMetadata = {
  account?: string;
  keyName?: string;
  totalQuota?: number;
  extraQuota?: number;
};

function loadIxSavedCredentials(): IxSavedCredentials {
  const fallback: IxSavedCredentials = {
    account: "",
    password: IX_DEFAULT_PASSWORD,
  };

  if (typeof window === "undefined") {
    return fallback;
  }

  try {
    const raw = window.localStorage.getItem(IX_CREDENTIALS_STORAGE_KEY);
    if (!raw) {
      return fallback;
    }

    const parsed = JSON.parse(raw) as Partial<IxSavedCredentials>;
    return {
      account: typeof parsed.account === "string" ? parsed.account : "",
      password:
        typeof parsed.password === "string"
          ? parsed.password
          : IX_DEFAULT_PASSWORD,
    };
  } catch (error) {
    console.warn("[IX] Failed to load saved credentials:", error);
    return fallback;
  }
}

function saveIxCredentials(credentials: IxSavedCredentials): boolean {
  if (typeof window === "undefined") {
    return false;
  }

  try {
    window.localStorage.setItem(
      IX_CREDENTIALS_STORAGE_KEY,
      JSON.stringify(credentials),
    );
    return true;
  } catch (error) {
    console.warn("[IX] Failed to save credentials:", error);
    return false;
  }
}

export const IX_USAGE_SCRIPT_CODE = `(() => {
  const timezone = "Asia/Shanghai";
  const pad = function (value) {
    const text = String(value);
    return text.length < 2 ? "0" + text : text;
  };
  const toShanghaiDate = function (date) {
    return new Date(date.getTime() + 8 * 60 * 60 * 1000);
  };
  const end = new Date();
  const shanghaiEnd = toShanghaiDate(end);
  const shanghaiStart = new Date(Date.UTC(
    shanghaiEnd.getUTCFullYear(),
    shanghaiEnd.getUTCMonth(),
    1
  ));
  const formatDate = function (date) {
    return date.getUTCFullYear() + "-" + pad(date.getUTCMonth() + 1) + "-" + pad(date.getUTCDate());
  };
  const startDate = formatDate(shanghaiStart);
  const endDate = formatDate(shanghaiEnd);

  return {
    request: {
      url: "{{baseUrl}}/usage?days=30&start_date=" + startDate + "&end_date=" + endDate + "&timezone=" + timezone,
      method: "GET",
      headers: {
        "Authorization": "Bearer {{apiKey}}",
        "Accept": "application/json",
        "User-Agent": "ccc-switch/1.0"
      }
    },
    extractor: function (response) {
      const root = response && (response.data || response.result || response);
      if (response && response.success === false) {
        return {
          isValid: false,
          invalidMessage: response.message || response.error || "IX 用量查询失败"
        };
      }
      const list =
        Array.isArray(root) ? root :
        root && Array.isArray(root.items) ? root.items :
        root && Array.isArray(root.keys) ? root.keys :
        root && Array.isArray(root.list) ? root.list :
        root && Array.isArray(root.records) ? root.records :
        null;
      const data = list && list.length > 0 ? list[0] : root || {};
      const firstNumber = function (source, keys) {
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[index];
          const value = source && source[key];
          if (typeof value === "number" && isFinite(value)) return value;
          if (typeof value === "string" && value.trim() !== "" && isFinite(Number(value))) {
            return Number(value);
          }
        }
        return undefined;
      };
      const firstText = function (source, keys) {
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[index];
          const value = source && source[key];
          if (typeof value === "string" && value.trim() !== "") return value.trim();
        }
        return undefined;
      };
      const firstNumberFrom = function (sources, keys) {
        for (let index = 0; index < sources.length; index += 1) {
          const value = firstNumber(sources[index], keys);
          if (value !== undefined) return value;
        }
        return undefined;
      };
      const numberOr = function (value, fallback) {
        return value === undefined ? fallback : value;
      };
      const normalizeUsdUnit = function (value) {
        const unit = value === undefined || value === null ? "" : String(value).trim();
        const lowerUnit = unit.toLowerCase();
        if (!unit || unit === "次" || unit === "美元" || unit === "$" || lowerUnit === "usd") {
          return "USD";
        }
        return unit;
      };
      const findObject = function (source, keys) {
        for (let index = 0; index < keys.length; index += 1) {
          const key = keys[index];
          const value = source && source[key];
          if (value && typeof value === "object") return value;
        }
        return undefined;
      };
      const collectRateLimits = function (source) {
        const limits = source && (source.rate_limits || source.rateLimits || source.limits);
        const result = [];
        if (Array.isArray(limits) && limits.length > 0) {
          for (let index = 0; index < limits.length; index += 1) {
            const item = limits[index];
            if (!item || typeof item !== "object") continue;
            const limitVal = firstNumber(item, ["limit", "total", "quota", "max", "entitlement"]);
            if (limitVal === undefined || limitVal <= 0) continue;
            const usedVal = numberOr(firstNumber(item, ["used", "usage", "current"]), 0);
            const remainingVal = numberOr(
              firstNumber(item, ["remaining", "left", "available"]),
              Math.max(limitVal - usedVal, 0)
            );
            const winName = String(item.window || item.window_name || item.name || "7d");
            const winStart = item.window_start || item.windowStart || null;
            const winReset =
              item.reset_at ||
              item.resets_at ||
              item.resetAt ||
              item.next_reset_at ||
              item.nextResetAt ||
              resetFromWindowStart(winStart, winName) ||
              null;
            result.push({
              window: winName,
              limit: limitVal,
              used: usedVal,
              remaining: remainingVal,
              windowStart: winStart,
              resetsAt: winReset
            });
          }
          return result;
        }
        const legacy = findObject(source, ["seven_day", "sevenDay", "weekly", "week", "rate_limit"]);
        if (legacy) {
          const limitVal = firstNumber(legacy, ["limit", "total", "quota", "max", "entitlement"]);
          if (limitVal !== undefined && limitVal > 0) {
            const usedVal = numberOr(firstNumber(legacy, ["used", "usage", "current"]), 0);
            const remainingVal = numberOr(
              firstNumber(legacy, ["remaining", "left", "available"]),
              Math.max(limitVal - usedVal, 0)
            );
            const winName = String(legacy.window || legacy.window_name || legacy.name || "7d");
            const winStart = legacy.window_start || legacy.windowStart || null;
            result.push({
              window: winName,
              limit: limitVal,
              used: usedVal,
              remaining: remainingVal,
              windowStart: winStart,
              resetsAt:
                legacy.reset_at ||
                legacy.resets_at ||
                legacy.resetAt ||
                resetFromWindowStart(winStart, winName) ||
                null
            });
          }
        }
        return result;
      };
      const resetFromWindowStart = function (windowStart, windowName) {
        if (!windowStart) return null;
        const startedAt = new Date(windowStart);
        if (isNaN(startedAt.getTime())) return null;
        const match = String(windowName || "").match(/^(\\d+)([dhm])$/);
        if (!match) return null;
        const count = Number(match[1]);
        const unit = match[2];
        const resetAt = new Date(startedAt.getTime());
        if (unit === "d") resetAt.setDate(resetAt.getDate() + count);
        if (unit === "h") resetAt.setHours(resetAt.getHours() + count);
        if (unit === "m") resetAt.setMinutes(resetAt.getMinutes() + count);
        return resetAt.toISOString();
      };
      const usage = findObject(data, ["usage"]) || data;
      const today = findObject(usage, ["today", "daily", "day", "current_day", "today_usage"]) || data;
      const period = findObject(usage, ["total", "last_30_days", "last30Days", "thirty_days", "month", "period"]) || usage;
      const quotaObj = findObject(data, ["quota"]);
      const rateLimits = collectRateLimits(data);
      const primaryRateLimit =
        rateLimits.find(function (item) {
          return String(item.window || "").toLowerCase() === "7d";
        }) ||
        rateLimits[0] ||
        null;
      const todayUsed = numberOr(
        firstNumber(today, ["actual_cost", "cost", "today_usd", "todayUsd", "today_cost", "todayCost", "total_cost", "amount", "usd", "used", "value"]),
        0
      );
      const allTimeUsed = numberOr(
        firstNumber(period, ["actual_cost", "cost", "total_cost", "last_30_usd", "last30Usd", "last30_cost", "last30Cost", "amount", "usd", "used", "value"]),
        todayUsed
      );
      let dailySum = undefined;
      if (Array.isArray(data.daily_usage) && data.daily_usage.length > 0) {
        let sum = 0;
        let hasCost = false;
        for (let index = 0; index < data.daily_usage.length; index += 1) {
          const entry = data.daily_usage[index];
          const val = firstNumber(entry, ["actual_cost", "cost", "total_cost", "usd"]);
          if (val !== undefined) {
            sum += val;
            hasCost = true;
          }
        }
        if (hasCost) dailySum = sum;
      }
      const periodUsed = dailySum !== undefined ? dailySum : allTimeUsed;
      const hasRateLimit = primaryRateLimit !== null;
      const quotaLimit = primaryRateLimit ? primaryRateLimit.limit : 0;
      const quotaUsed = primaryRateLimit ? primaryRateLimit.used : 0;
      const quotaRemaining = primaryRateLimit ? primaryRateLimit.remaining : 0;
      const quotaWindow = primaryRateLimit ? primaryRateLimit.window : "7d";
      const quotaUnit = normalizeUsdUnit((quotaObj && quotaObj.unit) || data.unit || data.currency);
      const rawTotalQuota =
        firstNumber(quotaObj, ["limit", "total", "quota"]) !== undefined
          ? firstNumber(quotaObj, ["limit", "total", "quota"])
          : firstNumberFrom([data, usage], [
              "total_quota",
              "totalQuota",
              "quota_total",
              "quotaTotal",
              "credit_limit",
              "creditLimit",
              "total_credit",
              "totalCredit"
            ]);
      const totalQuota =
        rawTotalQuota !== undefined && rawTotalQuota > 0
          ? rawTotalQuota
          : undefined;
      const totalUsed =
        totalQuota !== undefined
          ? numberOr(
              firstNumberFrom([quotaObj, data, usage], [
                "used",
                "total_used",
                "totalUsed",
                "used_quota",
                "usedQuota",
                "quota_used",
                "quotaUsed",
                "used_credit",
                "usedCredit"
              ]),
              allTimeUsed
            )
          : allTimeUsed;
      const totalRemaining =
        totalQuota !== undefined
          ? numberOr(
              firstNumberFrom([quotaObj, data, usage], [
                "remaining",
                "total_remaining",
                "totalRemaining",
                "remaining_quota",
                "remainingQuota",
                "quota_remaining",
                "quotaRemaining",
                "remaining_credit",
                "remainingCredit"
              ]),
              Math.max(totalQuota - numberOr(totalUsed, 0), 0)
            )
          : undefined;
      const rawExtraQuota = firstNumberFrom([data, usage], [
        "extra_quota",
        "extraQuota",
        "bonus_quota",
        "bonusQuota",
        "additional_quota",
        "additionalQuota",
        "gift_quota",
        "giftQuota"
      ]);
      const extraQuota =
        rawExtraQuota !== undefined && rawExtraQuota > 0
          ? rawExtraQuota
          : undefined;
      const extraUsed =
        extraQuota !== undefined
          ? numberOr(
              firstNumberFrom([data, usage], [
                "extra_quota_used",
                "extraQuotaUsed",
                "extra_used",
                "extraUsed",
                "bonus_used",
                "bonusUsed"
              ]),
              0
            )
          : undefined;
      const extraRemaining =
        extraQuota !== undefined
          ? numberOr(
              firstNumberFrom([data, usage], [
                "extra_quota_remaining",
                "extraQuotaRemaining",
                "extra_remaining",
                "extraRemaining",
                "bonus_remaining",
                "bonusRemaining"
              ]),
              Math.max(extraQuota - numberOr(extraUsed, 0), 0)
            )
          : undefined;
      const windowStart = primaryRateLimit ? primaryRateLimit.windowStart : null;
      const resetsAt = primaryRateLimit ? primaryRateLimit.resetsAt : null;
      const rawKeyName = firstText(data, ["name", "key_name", "keyName", "api_key_name", "apiKeyName"]);
      const keyName = rawKeyName && rawKeyName.toLowerCase() !== "default" ? rawKeyName : "";
      const rawKeyValue = data.api_key || data.apiKey || data.key || data.sk || "{{apiKey}}";
      const rawKey = rawKeyValue ? String(rawKeyValue) : "";
      const maskedKey = rawKey && rawKey.length > 10
        ? rawKey.slice(0, 6) + "..." + rawKey.slice(-4)
        : "";
      const createdAt = data.created_at || data.createdAt || "";
      const updatedAt = data.updated_at || data.updatedAt || "";
      const expiresAt = data.expires_at || data.expiresAt || data.expire_at || "";
      const rawDaysUntilExpiry = firstNumber(data, ["days_until_expiry", "daysUntilExpiry"]);
      let daysUntilExpiry =
        rawDaysUntilExpiry !== undefined && rawDaysUntilExpiry >= 0
          ? rawDaysUntilExpiry
          : null;
      if (daysUntilExpiry === null && expiresAt) {
        const expMs = new Date(expiresAt).getTime();
        if (!isNaN(expMs)) {
          daysUntilExpiry = expMs <= Date.now() ? 0 : Math.floor((expMs - Date.now()) / 86400000);
        }
      }
      const status = data.status || (data.active === false || data.is_active === false ? "inactive" : "active");
      const meta = {
        type: "ix_gogoai_usage",
        keyName: keyName,
        maskedKey: maskedKey,
        group: firstText(data, ["group", "model_group", "planName"]) || "codex",
        multiplier: firstText(data, ["multiplier", "rate"]) || "",
        todayUsd: todayUsed,
        last30Usd: periodUsed,
        allTimeUsd: allTimeUsed,
        hasRateLimit: hasRateLimit,
        rateLimits: rateLimits,
        quotaLabel: quotaWindow,
        quotaUsed: quotaUsed,
        quotaLimit: quotaLimit,
        quotaRemaining: quotaRemaining,
        quotaUnit: quotaUnit,
        totalQuota: totalQuota,
        totalUsed: totalUsed,
        totalRemaining: totalRemaining,
        extraQuota: extraQuota,
        extraUsed: extraUsed,
        extraRemaining: extraRemaining,
        quotaWindowStart: windowStart,
        resetsAt: resetsAt,
        expiresAt: expiresAt,
        status: status,
        daysUntilExpiry: daysUntilExpiry,
        mode: data.mode || "",
        createdAt: createdAt,
        updatedAt: updatedAt,
        startDate: startDate,
        endDate: endDate,
        timezone: timezone
      };

      return [
        {
          planName: "IX",
          total: totalQuota,
          used: totalUsed !== undefined ? totalUsed : periodUsed,
          remaining: totalRemaining,
          unit: quotaUnit,
          extra: JSON.stringify(meta)
        }
      ];
    }
  };
})()`;

function escapeTomlBasicString(value: string): string {
  return value.replace(/["\\\u0000-\u001f]/g, (ch) => {
    switch (ch) {
      case '"':
        return '\\"';
      case "\\":
        return "\\\\";
      case "\b":
        return "\\b";
      case "\t":
        return "\\t";
      case "\n":
        return "\\n";
      case "\f":
        return "\\f";
      case "\r":
        return "\\r";
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
    }
  });
}

function buildCodexConfig(baseUrl: string, apiKey: string): string {
  const escapedBaseUrl = escapeTomlBasicString(baseUrl);
  const escapedApiKey = escapeTomlBasicString(apiKey);

  return ixCodexTemplate.replace(/\{baseUrl\}|\{apiKey\}/g, (field) =>
    field === "{baseUrl}" ? escapedBaseUrl : escapedApiKey,
  );
}

function codexOpenaiBaseUrl(raw: string): string {
  const base = raw.trim().replace(/\/+$/, "");
  if (/\/v\d+$/i.test(base)) {
    return base;
  }
  return `${base}/v1`;
}

function fingerprintApiKey(apiKey: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < apiKey.length; index += 1) {
    hash ^= apiKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(36).padStart(7, "0");
}

function ixProviderIdForApiKey(apiKey: string): string {
  return `ix-gogoai-${fingerprintApiKey(apiKey)}`;
}

function meaningfulIxName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "default") return undefined;

  return trimmed;
}

function ixAccountSlug(account: string): string | undefined {
  const base = account.trim().split("@")[0] ?? "";
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  return slug || undefined;
}

function resolveIxProviderName(
  apiKey: string,
  existingProvider?: Provider,
  metadata?: IxProviderMetadata,
): string {
  const keyName = meaningfulIxName(metadata?.keyName);
  if (keyName) return keyName;

  const existingName = meaningfulIxName(existingProvider?.name);
  if (existingName) return existingName;

  const accountSlug = ixAccountSlug(metadata?.account ?? "");
  if (accountSlug) return `codex-${accountSlug}`;

  return `codex-${fingerprintApiKey(apiKey)}`;
}

function isIxGogoaiProvider(provider: Provider | undefined): boolean {
  if (!provider) return false;
  return (
    provider.meta?.providerType === "ix_gogoai" ||
    provider.settingsConfig?.__ccSwitchProviderType === "ix_gogoai"
  );
}

function findIxProviderByApiKey(
  providers: Record<string, Provider>,
  apiKey: string,
): { id: string; provider: Provider } | undefined {
  const normalizedApiKey = apiKey.trim();
  if (!normalizedApiKey) return undefined;

  for (const [id, provider] of Object.entries(providers)) {
    if (
      isIxGogoaiProvider(provider) &&
      resolveIxProviderApiKey(provider) === normalizedApiKey
    ) {
      return { id, provider };
    }
  }

  return undefined;
}

const fallbackModel = "gpt-6.2-sol";
function isIxModel(id: unknown): id is string {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9._:/+-]{1,160}$/.test(id) &&
    /(?:^|[-/:_.])(?:terra|sol|astra)(?:$|[-/:_.])/i.test(id)
  );
}
const ixOrigin = /^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}$/;
const modelCacheMs = 5 * 60_000;
const ixRoutesKey = ["ix", "routes"] as const;
function getIxRoutes() {
  return queryClient.fetchQuery({
    queryKey: ixRoutesKey,
    queryFn: fetchIxRoutes,
    staleTime: 60_000,
    retry: false,
  });
}
async function fetchIxRoutes(): Promise<{
  routes: string[];
  defaultModel: string;
}> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(
      "https://x-api.gogoais.com/api/public/codex-routes",
      {
        signal: controller.signal,
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      },
    );
    if (!response.ok) throw Error();
    const data = await response.json();
    if (!Array.isArray(data.routes)) throw Error();

    return {
      routes: data.routes
        .filter((url: unknown) => typeof url === "string" && ixOrigin.test(url))
        .slice(0, 20),
      defaultModel: isIxModel(data.defaultModel)
        ? data.defaultModel
        : fallbackModel,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function createIxProvider(
  apiKey: string,
  baseUrl: string,
  providerId: string,
  providerName: string,
  existingProvider?: Provider,
  metadata?: IxProviderMetadata,
): Promise<Provider> {
  const ixDefaultModel = await getIxRoutes()
    .then((data) => data.defaultModel)
    .catch(
      () => existingProvider?.settingsConfig.ixDefaultModel || fallbackModel,
    );
  const usageScript = createIxUsageScript();
  const parsed = parse(
    existingProvider?.settingsConfig.config ||
      buildCodexConfig(baseUrl, apiKey),
  );
  parsed.model = parsed.review_model =
    existingProvider?.settingsConfig.ixModel || ixDefaultModel;
  parsed.model_reasoning_effort =
    existingProvider?.settingsConfig.ixEffort ?? "low";
  const config = stringify(parsed);
  const keyFingerprint = fingerprintApiKey(apiKey);

  return {
    ...existingProvider,
    id: providerId,
    name: providerName,
    websiteUrl: IX_CODE_BASE_URL,
    category: "third_party",
    icon: "default",
    iconColor: "#6B7280",
    settingsConfig: {
      ...existingProvider?.settingsConfig,
      ixDefaultModel,
      __ccSwitchProviderType: "ix_gogoai",
      apiKey,
      auth: {
        auth_mode: "apikey",
        OPENAI_API_KEY: apiKey,
      },
      env: {
        OPENAI_API_KEY: apiKey,
      },
      config,
    },
    notes: existingProvider?.notes?.startsWith("IX 账号自动配置")
      ? undefined
      : existingProvider?.notes,
    meta: {
      ...(existingProvider?.meta ?? {}),
      providerType: "ix_gogoai",
      apiFormat: "openai_responses",
      endpointAutoSelect: false,
      ixKeyFingerprint: keyFingerprint,
      ixAccount: metadata?.account,
      ixKeyName: meaningfulIxName(metadata?.keyName) ?? providerName,
      ixTotalQuota: metadata?.totalQuota,
      ixExtraQuota: metadata?.extraQuota,
      usage_script: usageScript,
    },
    createdAt: existingProvider?.createdAt ?? Date.now(),
    sortIndex: existingProvider?.sortIndex,
  };
}

function mergeIxProviderDefaults(provider: Provider): Provider {
  const apiKey = resolveIxProviderApiKey(provider);
  const currentConfig =
    typeof provider.settingsConfig?.config === "string"
      ? provider.settingsConfig.config
      : "";
  const baseUrl = codexOpenaiBaseUrl(
    extractCodexBaseUrl(currentConfig) || IX_CODE_BASE_URL,
  );
  const settingsConfig = apiKey
    ? {
        ...(provider.settingsConfig ?? {}),
        __ccSwitchProviderType: "ix_gogoai",
        apiKey,
        auth: {
          ...(provider.settingsConfig?.auth ?? {}),
          auth_mode: "apikey",
          OPENAI_API_KEY: apiKey,
        },
        env: {
          ...(provider.settingsConfig?.env ?? {}),
          OPENAI_API_KEY: apiKey,
        },
        config: currentConfig || buildCodexConfig(baseUrl, apiKey),
      }
    : (provider.settingsConfig ?? {});

  return {
    ...provider,
    name:
      meaningfulIxName(provider.name) ??
      (apiKey ? resolveIxProviderName(apiKey, provider) : "IX Codex"),
    websiteUrl: provider.websiteUrl || IX_CODE_BASE_URL,
    category: provider.category || "third_party",
    settingsConfig,
    meta: {
      ...(provider.meta ?? {}),
      providerType: "ix_gogoai",
      apiFormat: "openai_responses",
      endpointAutoSelect: false,
      ixKeyFingerprint: apiKey
        ? (provider.meta?.ixKeyFingerprint ?? fingerprintApiKey(apiKey))
        : provider.meta?.ixKeyFingerprint,
      ixKeyName:
        meaningfulIxName(provider.meta?.ixKeyName) ??
        meaningfulIxName(provider.name) ??
        (apiKey ? resolveIxProviderName(apiKey, provider) : "IX Codex"),
      usage_script: createIxUsageScript(),
    },
  };
}

function resolveIxProviderApiKey(provider: Provider): string {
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

function createIxUsageScript() {
  return createUsageScript({
    enabled: true,
    language: "javascript",
    templateType: TEMPLATE_TYPES.CUSTOM,
    code: IX_USAGE_SCRIPT_CODE,
    timeout: 15,
    autoQueryInterval: 30,
  });
}

interface CodexIxQuickSetupProps {
  slot?: HTMLDivElement | null;
  currentId: string;
  isProxyMode?: boolean;
  onApplied: (selection?: { model: string; effort: string }) => void;
  providers: Record<string, Provider>;
  onConfigured?: () => void | Promise<void>;
}

export function CodexIxQuickSetup({
  slot,
  providers,
  currentId,
  isProxyMode = false,
  onApplied,
  onConfigured,
}: CodexIxQuickSetupProps) {
  const [applyingOfficial, setApplyingOfficial] = useState(false);
  const active = providers[currentId];
  async function applyOfficial() {
    if (applyingOfficial || !active) return;
    setApplyingOfficial(true);
    try {
      await providersApi.switch(active.id, "codex");
      onApplied();
      await onConfigured?.();
    } catch {
      toast.error("官方配置应用失败，请重试");
    } finally {
      setApplyingOfficial(false);
    }
  }
  const [credentials, setCredentials] = useState<IxSavedCredentials>(() =>
    loadIxSavedCredentials(),
  );
  const [entryMode, setEntryMode] = useState<"account" | "apiKey">("apiKey");
  const [showPassword, setShowPassword] = useState(false);
  const [credentialsSaveStatus, setCredentialsSaveStatus] = useState<
    "saved" | "saving" | "failed"
  >("saved");
  const [relayApiKey, setRelayApiKey] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isApplyingRelayKey, setIsApplyingRelayKey] = useState(false);
  const [isSyncingUsageScript, setIsSyncingUsageScript] = useState(false);
  const account = credentials.account;
  const password = credentials.password;
  const credentialsSaveMessage =
    credentialsSaveStatus === "saving"
      ? " 正在保存..."
      : credentialsSaveStatus === "failed"
        ? " 自动保存失败。"
        : " 已保存。";

  useEffect(() => {
    setCredentialsSaveStatus("saving");
    const timer = window.setTimeout(() => {
      setCredentialsSaveStatus(
        saveIxCredentials({
          account,
          password,
        })
          ? "saved"
          : "failed",
      );
    }, 250);

    return () => window.clearTimeout(timer);
  }, [account, password]);

  useEffect(() => {
    if (isSyncingUsageScript) {
      return;
    }

    const staleEntry = Object.entries(providers).find(([, provider]) => {
      if (!isIxGogoaiProvider(provider)) return false;

      const script = provider.meta?.usage_script;
      const apiKey = resolveIxProviderApiKey(provider);
      const hasCanonicalKey =
        !apiKey ||
        (provider.settingsConfig?.auth?.OPENAI_API_KEY === apiKey &&
          provider.settingsConfig?.env?.OPENAI_API_KEY === apiKey &&
          provider.settingsConfig?.apiKey === apiKey);
      const hasLiveAuthCompatMarker =
        provider.settingsConfig?.__ccSwitchProviderType === "ix_gogoai";
      const hasDisplayName = Boolean(meaningfulIxName(provider.name));

      return !(
        hasCanonicalKey &&
        hasLiveAuthCompatMarker &&
        hasDisplayName &&
        script?.enabled &&
        script.code === IX_USAGE_SCRIPT_CODE &&
        script.autoQueryInterval === 30
      );
    });

    if (!staleEntry) {
      return;
    }

    const [providerId, provider] = staleEntry;

    setIsSyncingUsageScript(true);
    const nextProvider = mergeIxProviderDefaults(provider);

    providersApi
      .update(nextProvider, "codex", providerId)
      .then(() => onConfigured?.())
      .catch((error) => {
        console.warn("[IX] Failed to sync usage script:", error);
      })
      .finally(() => setIsSyncingUsageScript(false));
  }, [isSyncingUsageScript, onConfigured, providers]);

  const handleSetup = useCallback(async () => {
    const normalizedAccount = account.trim();
    if (!normalizedAccount || !password) {
      toast.error("请输入 ix 账号密码");
      return;
    }

    setIsLoading(true);
    try {
      const result = await codexGogoaisApi.login({
        account: normalizedAccount,
        password,
        loginBaseUrl: IX_KEY_ENDPOINT,
        codeBaseUrl: IX_CODE_BASE_URL,
      });
      const existingMatch = findIxProviderByApiKey(providers, result.apiKey);
      const providerId =
        existingMatch?.id ?? ixProviderIdForApiKey(result.apiKey);
      const providerName = resolveIxProviderName(
        result.apiKey,
        existingMatch?.provider,
        {
          account: normalizedAccount,
          keyName: result.keyName,
          totalQuota: result.quota,
          extraQuota: result.extraQuota,
        },
      );
      const provider = await createIxProvider(
        result.apiKey,
        result.baseUrl,
        providerId,
        providerName,
        existingMatch?.provider,
        {
          account: normalizedAccount,
          keyName: result.keyName,
          totalQuota: result.quota,
          extraQuota: result.extraQuota,
        },
      );
      const exists = Boolean(existingMatch);

      if (exists) {
        await providersApi.update(provider, "codex", providerId);
      } else {
        await providersApi.add(provider, "codex");
      }
      await providersApi.switch(providerId, "codex");
      void warmUpIxModelCatalog(
        provider,
        result.apiKey,
        result.baseUrl,
        onConfigured,
      );
      onApplied();

      toast.success(`已获取并配置 ${providerName}，用量查询已启用`);
      await onConfigured?.();
    } catch (err) {
      console.warn("[IX] Codex quick setup failed:", err);
      toast.error(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "ix 账号配置失败，请检查账号密码",
      );
    } finally {
      setIsLoading(false);
    }
  }, [account, password, providers, onConfigured, onApplied]);

  const handleApplyRelayKey = useCallback(async () => {
    const normalizedApiKey = relayApiKey.trim();
    if (!normalizedApiKey) {
      toast.error("请输入中转 API Key");
      return;
    }

    setIsApplyingRelayKey(true);
    try {
      const existingMatch = findIxProviderByApiKey(providers, normalizedApiKey);
      const providerId =
        existingMatch?.id ?? ixProviderIdForApiKey(normalizedApiKey);
      const providerName = resolveIxProviderName(
        normalizedApiKey,
        existingMatch?.provider,
      );
      const provider = await createIxProvider(
        normalizedApiKey,
        codexOpenaiBaseUrl(IX_CODE_BASE_URL),
        providerId,
        providerName,
        existingMatch?.provider,
      );
      const exists = Boolean(existingMatch);

      if (exists) {
        await providersApi.update(provider, "codex", providerId);
      } else {
        await providersApi.add(provider, "codex");
      }
      await providersApi.switch(providerId, "codex");
      void warmUpIxModelCatalog(
        provider,
        normalizedApiKey,
        codexOpenaiBaseUrl(IX_CODE_BASE_URL),
        onConfigured,
      );
      onApplied();

      setRelayApiKey("");
      toast.success(`中转 API Key 已写入 ${providerName} 并生效`);
      await onConfigured?.();
    } catch (err) {
      console.warn("[IX] Codex relay API key setup failed:", err);
      toast.error(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "中转 API Key 配置失败，请检查后重试",
      );
    } finally {
      setIsApplyingRelayKey(false);
    }
  }, [relayApiKey, providers, onConfigured, onApplied]);

  return (
    <div className="mt-5 space-y-3 px-6">
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <KeyRound className="h-4 w-4 text-muted-foreground" />
        IX Codex 快速配置
      </div>
      {isProxyMode && (
        <div
          role="status"
          className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          当前 Codex 处于本地路由（代理）模式：下方快速配置仅保存/切换供应商条目，实际流量仍由顶部「路由」页签接管。如需直连中转，请先切回「直连」模式。
        </div>
      )}
      <div className="space-y-3">
        {slot &&
          active &&
          !isIxGogoaiProvider(active) &&
          (active.category === "official" ||
            (!active.settingsConfig?.auth?.OPENAI_API_KEY &&
              !extractCodexExperimentalBearerToken(
                active.settingsConfig?.config || "",
              ))) &&
          createPortal(
            <div className="flex justify-end border-t border-border py-3">
              <Button
                size="sm"
                disabled={applyingOfficial}
                onClick={applyOfficial}
              >
                {applyingOfficial ? "应用中…" : "应用配置"}
              </Button>
            </div>,
            slot,
          )}
        {isIxGogoaiProvider(providers[currentId]) &&
          mountConnection(
            <IxConnection
              key={JSON.stringify([
                currentId,
                fingerprintApiKey(resolveIxProviderApiKey(active) || ""),
                active.settingsConfig.ixModel,
                active.settingsConfig.ixEffort,
              ])}
              provider={providers[currentId]}
              onApplied={onApplied}
              onConfigured={onConfigured}
            />,
            slot,
          )}
        <PageTabs
          aria-label="IX 配置方式"
          value={entryMode}
          onValueChange={setEntryMode}
          items={[
            { value: "apiKey", label: "中转 API Key" },
            { value: "account", label: "账号密码" },
          ]}
        />

        {entryMode === "account" && (
          <div className="mt-0 space-y-2">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] md:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="ix-account">IX 账号</Label>
                <Input
                  id="ix-account"
                  value={account}
                  onChange={(event) =>
                    setCredentials((current) => ({
                      ...current,
                      account: event.target.value,
                    }))
                  }
                  placeholder="请输入账号"
                  autoComplete="username"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ix-password">密码</Label>
                <div className="relative">
                  <Input
                    id="ix-password"
                    type={showPassword ? "text" : "password"}
                    value={password}
                    onChange={(event) =>
                      setCredentials((current) => ({
                        ...current,
                        password: event.target.value,
                      }))
                    }
                    placeholder="请输入密码"
                    autoComplete="current-password"
                    className="pr-10"
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void handleSetup();
                      }
                    }}
                  />
                  <TooltipProvider delayDuration={300}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={() => setShowPassword((value) => !value)}
                          className="absolute inset-y-0 right-0 flex w-10 items-center justify-center rounded-r-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          aria-label={showPassword ? "隐藏密码" : "显示密码"}
                          title={showPassword ? "隐藏密码" : "显示密码"}
                        >
                          {showPassword ? (
                            <EyeOff className="h-4 w-4" />
                          ) : (
                            <Eye className="h-4 w-4" />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {showPassword ? "隐藏已保存密码" : "查看已保存密码"}
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </div>
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      onClick={() => void handleSetup()}
                      disabled={isLoading}
                      aria-label="获取 API Key 并配置 IX Codex"
                      className="gap-1.5 whitespace-nowrap"
                    >
                      {isLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <KeyRound className="h-4 w-4" />
                      )}
                      直接获取
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    获取 Key 并切换对应 IX Codex 环境
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
            <p className="text-xs text-muted-foreground">
              账号密码会自动保存在本机；获取后自动配置对应 IX Codex 环境、切换到
              https://code.gogoais.com/v1，并自动启用用量查询。
              {credentialsSaveMessage}
            </p>
          </div>
        )}

        {entryMode === "apiKey" && (
          <div className="mt-0 space-y-2">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
              <div className="space-y-1.5">
                <Label htmlFor="ix-relay-api-key">中转 API Key</Label>
                <Input
                  id="ix-relay-api-key"
                  type="password"
                  value={relayApiKey}
                  onChange={(event) => setRelayApiKey(event.target.value)}
                  placeholder="sk-..."
                  autoComplete="off"
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void handleApplyRelayKey();
                    }
                  }}
                />
              </div>
              <TooltipProvider delayDuration={300}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      onClick={() => void handleApplyRelayKey()}
                      disabled={isApplyingRelayKey}
                      aria-label="写入中转 API Key 并立即生效"
                      className="gap-1.5 whitespace-nowrap"
                    >
                      {isApplyingRelayKey ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ShieldCheck className="h-4 w-4" />
                      )}
                      直接生效
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    写入 Key 并切换对应 IX Codex 环境
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>
            <p className="text-xs text-muted-foreground">
              使用同一个中转地址 https://code.gogoais.com/v1；保存后会立即切换到
              对应 IX Codex 环境。
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function mountConnection(
  element: React.ReactElement,
  slot?: HTMLDivElement | null,
) {
  return slot ? createPortal(element, slot) : element;
}

function ixCatalogKey(providerId: string, key: string, origin: string) {
  return ["ix", "models", providerId, fingerprintApiKey(key), origin] as const;
}
function loadIxModels(providerId: string, key: string, origin: string) {
  const base = origin + "/v1";
  return queryClient.fetchQuery({
    queryKey: ixCatalogKey(providerId, key, origin),
    staleTime: modelCacheMs,
    gcTime: 1_800_000,
    retry: false,
    queryFn: async () => {
      const list = await fetchModelsForConfig(
        base,
        key,
        false,
        base + "/models",
      );
      const ids = Array.from(
        new Set(list.map((item) => item.id).filter(isIxModel)),
      );
      if (!ids.length) throw Error();
      return ids;
    },
  });
}

async function warmUpIxModelCatalog(
  provider: Provider,
  apiKey: string,
  baseUrl: string,
  onConfigured?: () => void | Promise<void>,
) {
  const origin = baseUrl.replace(/\/v\d+\/?$/i, "");
  if (!apiKey || !ixOrigin.test(origin)) return;
  try {
    const ids = await loadIxModels(provider.id, apiKey, origin);
    if (!ids.length) return;
    const existingModels: Array<{ model: string }> =
      provider.settingsConfig?.modelCatalog?.models ?? [];
    const existingIds = existingModels.map((row) => row.model);
    if (ids.every((id) => existingIds.includes(id)) && existingIds.length > 0) {
      return;
    }
    const selected =
      provider.settingsConfig?.ixModel ??
      provider.settingsConfig?.ixDefaultModel ??
      ids[0];
    const mergedIds = Array.from(new Set([selected, ...ids, ...existingIds]));
    const nextSettings = {
      ...provider.settingsConfig,
      modelCatalog: {
        ...provider.settingsConfig?.modelCatalog,
        models: mergedIds.map(
          (model) =>
            existingModels.find((row) => row.model === model) ?? { model },
        ),
      },
    };
    await providersApi.update(
      { ...provider, settingsConfig: nextSettings },
      "codex",
      provider.id,
    );
    await onConfigured?.();
  } catch {
    // 后台预拉取失败静默忽略，用户仍可点击「应用配置」手动重试
  }
}

function IxConnection({
  provider,
  onConfigured,
  onApplied,
}: Pick<CodexIxQuickSetupProps, "onConfigured" | "onApplied"> & {
  provider: Provider;
}) {
  const key = resolveIxProviderApiKey(provider);
  const saved =
    extractCodexBaseUrl(provider.settingsConfig.config)?.replace(
      /\/v1\/?$/,
      "",
    ) || IX_CODE_BASE_URL;
  const [origin, setOrigin] = useState(saved);
  const [routes, setRoutes] = useState<string[]>(
    () =>
      queryClient.getQueryData<{ routes: string[] }>(ixRoutesKey)?.routes ?? [],
  );
  const [defaultModel, setDefaultModel] = useState<string>(
    isIxModel(provider.settingsConfig.ixDefaultModel)
      ? provider.settingsConfig.ixDefaultModel
      : fallbackModel,
  );
  const [override, setModel] = useState<string | undefined>(
    isIxModel(provider.settingsConfig.ixModel)
      ? provider.settingsConfig.ixModel
      : undefined,
  );
  const model = override ?? defaultModel;
  const [effort, setEffort] = useState<string>(
    provider.settingsConfig.ixEffort ?? "low",
  );
  const [models, setModels] = useState<string[]>([]);
  const savedIds: string[] = (
    provider.settingsConfig.modelCatalog?.models ?? []
  )
    .map((row: { model: string }) => row.model)
    .filter(isIxModel);
  const additions = models.filter((id) => !savedIds.includes(id));
  const availableModels = Array.from(
    new Set<string>([
      model,
      defaultModel,
      ...models,
      ...(origin === saved ? savedIds : []),
    ]),
  );
  const [busy, setBusy] = useState(false);
  const [offline, setOffline] = useState(false);
  const routeVersion = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++routeVersion.current;
    try {
      const data = await getIxRoutes();
      if (version !== routeVersion.current) return;
      setRoutes(data.routes);
      setDefaultModel(data.defaultModel);
      setOffline(false);
      return data.routes;
    } catch {
      if (version === routeVersion.current) setOffline(true);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<
    Record<string, { label: string; color: string; ms?: number; ok?: boolean }>
  >({});
  const choices = Array.from(
    new Set([IX_CODE_BASE_URL, saved, origin, ...routes]),
  );
  const probeEndpoint = useCallback(async (url: string, force = false) => {
    if (!ixOrigin.test(url)) return;
    if (force) {
      await queryClient.invalidateQueries({ queryKey: ["ix", "latency", url] });
    }
    const [row] = await queryClient
      .fetchQuery({
        queryKey: ["ix", "latency", url],
        staleTime: force ? 0 : 30_000,
        retry: false,
        queryFn: () =>
          vscodeApi.testApiEndpoints([url + "/v1/models"], {
            timeoutSecs: 4,
          }),
      })
      .catch(() => []);
    const ms = row?.latency,
      status = row?.status;
    const ok =
      ms != null &&
      (status === 401 || (status != null && status >= 200 && status < 300));
    const color = !ok
      ? "bg-red-500"
      : (ms ?? Infinity) < 500
        ? "bg-emerald-500"
        : "bg-amber-500";
    const label =
      ms == null
        ? row?.error?.includes("超时")
          ? "超时"
          : "连接失败"
        : (ok ? "" : "HTTP " + status + " · ") + ms + " ms";
    setResults((old) => ({
      ...old,
      [url]: { color, label, ms: ms ?? undefined, ok },
    }));
  }, []);

  // 挂载或切换当前线路时自动做一次轻量连通性检测（走 30s 缓存），让状态灯即时可读
  useEffect(() => {
    void probeEndpoint(origin, false);
  }, [origin, probeEndpoint]);

  async function testRoutes(force = false) {
    if (testing) return;
    setTesting(true);

    try {
      const fresh = await refresh();
      await Promise.all(
        Array.from(
          new Set([IX_CODE_BASE_URL, saved, origin, ...(fresh ?? routes)]),
        )
          .filter((url) => ixOrigin.test(url))
          .map((url) => probeEndpoint(url, force)),
      );
    } finally {
      setTesting(false);
    }
  }

  const fastestHealthyRoute = (() => {
    let best: { url: string; ms: number } | null = null;
    for (const url of choices) {
      const r = results[url];
      if (r?.ok && typeof r.ms === "number") {
        if (!best || r.ms < best.ms) {
          best = { url, ms: r.ms };
        }
      }
    }
    return best;
  })();
  const currentRouteResult = results[origin];
  const shouldSuggestFasterRoute =
    fastestHealthyRoute !== null &&
    fastestHealthyRoute.url !== origin &&
    (!currentRouteResult?.ok ||
      (typeof currentRouteResult.ms === "number" &&
        currentRouteResult.ms - fastestHealthyRoute.ms >= 300));
  function indicator(url: string) {
    const result = results[url];
    return (
      <span className="flex min-w-0 items-center gap-2">
        <span
          className={
            "size-2 shrink-0 rounded-full " + (result?.color ?? "bg-zinc-400")
          }
        />
        <span className="truncate">{url.replace(/^https:\/\//, "")}</span>
        <span className="ml-auto whitespace-nowrap text-xs">
          {result?.label ?? (testing ? "测速中…" : "")}
        </span>
      </span>
    );
  }
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [cursor, setCursor] = useState(-1);
  const request = useRef(0);
  const anchor = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const term = query?.trim() ?? "";
  const filtered = availableModels.filter((id) =>
    id.toLowerCase().includes(term.toLowerCase()),
  );
  const custom = isIxModel(term) && !filtered.includes(term);
  const options = custom ? [...filtered, term] : filtered;
  function toggle(next: boolean) {
    if (next && !open && !loading) void run(false);
    if (!next) {
      setQuery(null);
      setCursor(-1);
    }
    setOpen(next);
  }
  function choose(id: string) {
    setModel(id);
    toggle(false);
  }
  function commitTypedModel() {
    if (
      isIxModel(term) &&
      (availableModels.includes(term) || term.includes("-"))
    ) {
      setModel(term);
    }
  }
  // Never send a key to an unconfirmed dropdown selection.
  useEffect(() => {
    if (!key || origin !== saved || !ixOrigin.test(saved)) return;
    let disposed = false;
    const check = () => {
      if (document.hidden) return;
      const before = request.current;
      void loadIxModels(provider.id, key, saved)
        .then((ids) => {
          if (!disposed && before === request.current) setModels(ids);
        })
        .catch(() => {
          /* Keep the saved list during background outages. */
        });
    };
    check();
    const timer = window.setInterval(check, 600_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [key, origin, saved, provider.id]);
  if (!key) return null;
  const savedModel = isIxModel(provider.settingsConfig.ixModel)
    ? provider.settingsConfig.ixModel
    : isIxModel(provider.settingsConfig.ixDefaultModel)
      ? provider.settingsConfig.ixDefaultModel
      : defaultModel;
  const savedEffort = provider.settingsConfig.ixEffort ?? "low";
  const isDirty =
    origin !== saved ||
    model.trim() !== savedModel ||
    effort !== savedEffort ||
    additions.length > 0;
  const base = origin + "/v1";
  async function run(apply: boolean) {
    if (!key || busy) return;
    const catalogKey = ixCatalogKey(provider.id, key, origin);
    if (!apply) {
      const cached = queryClient.getQueryState<string[]>(catalogKey);
      if (cached?.data) {
        setModels(cached.data);
        if (
          !cached.isInvalidated &&
          Date.now() - cached.dataUpdatedAt < modelCacheMs
        )
          return;
      }
    }
    const seq = ++request.current;
    const id = model.trim();
    if (apply && !/^[a-zA-Z0-9._:/+-]{1,160}$/.test(id)) {
      toast.error("请填写有效的模型 ID");
      return;
    }
    if (
      origin !== IX_CODE_BASE_URL &&
      origin !== saved &&
      !(await ask(
        "此线路将接收当前 API Key 和模型请求，确认信任 " + origin + "？",
        { kind: "warning" },
      ))
    )
      return;
    if (seq !== request.current) return;
    if (apply) setBusy(true);
    else setLoading(true);
    try {
      if (!apply) {
        const ids = await loadIxModels(provider.id, key, origin);
        if (seq === request.current) {
          setModels(ids);
          setCursor(-1);
        }
        return;
      }
      const settings = { ...provider.settingsConfig };
      const config = parse(settings.config || buildCodexConfig(base, key));
      const tables = config.model_providers as Record<
        string,
        Record<string, unknown>
      >;
      const table = tables[String(config.model_provider)];
      table.base_url = base;
      table.model_catalog_url = base + "/models";
      table.experimental_bearer_token = key;
      settings.ixEffort = effort;
      delete settings.ixLockSelection;
      config.model_reasoning_effort = effort;
      config.model = id;
      config.review_model = id;
      settings.config = stringify(config);
      settings.ixDefaultModel = defaultModel;
      if (override === undefined) delete settings.ixModel;
      else settings.ixModel = id;
      const previous = (settings.modelCatalog?.models ?? []).filter(
        (row: { model: string }) => isIxModel(row.model),
      );
      // Share an in-flight discovery request instead of publishing a catalogue
      // containing only the typed model while the first list is still loading.
      const discovered =
        !models.length &&
        (savedIds.length < 2 || origin !== saved) &&
        ixOrigin.test(origin)
          ? await loadIxModels(provider.id, key, origin).catch(() => [])
          : models;
      const rows = discovered.length
        ? Array.from(
            new Set([...discovered, ...(origin === saved ? savedIds : [])]),
          ).map(
            (model) =>
              previous.find(
                (row: { model: string }) => row.model === model,
              ) ?? { model },
          )
        : previous;
      if (rows.length)
        settings.modelCatalog = {
          ...settings.modelCatalog,
          models: [
            previous.find((row: { model: string }) => row.model === id) ?? {
              model: id,
            },
            ...rows.filter((row: { model: string }) => row.model !== id),
          ],
        };
      await providersApi.update(
        { ...provider, websiteUrl: origin, settingsConfig: settings },
        "codex",
        provider.id,
      );
      await providersApi.switch(provider.id, "codex");
      onApplied({ model: id, effort });
      await onConfigured?.();
    } catch (error) {
      if (seq !== request.current) return;
      if (
        apply &&
        String(error).includes("profile") &&
        String(error).includes("model")
      ) {
        toast.error(
          "当前 Codex profile 覆盖了模型配置，请检查 config.toml 的 [profiles] 设置。",
        );
        return;
      }
      toast.error(
        apply
          ? "配置未完成，请核对当前供应商并重试"
          : "无法获取模型，请检查线路或手动填写模型 ID",
      );
    } finally {
      if (apply) setBusy(false);
      else if (seq === request.current) setLoading(false);
    }
  }
  return (
    <fieldset
      disabled={busy}
      className="min-w-0 space-y-2 border-t border-border py-3 text-xs"
    >
      <legend className="sr-only">当前配置 · {provider.name}</legend>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 grow basis-60">
          <div className="flex items-center justify-between gap-2">
            <span>线路</span>
            <button
              type="button"
              disabled={busy || testing}
              onClick={() => void testRoutes(true)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-sky-700 transition-colors hover:bg-sky-500/10 disabled:opacity-50 dark:text-sky-300"
              title="测试全部可选线路的延迟与连通性"
            >
              {testing ? (
                <Loader2 className="size-3 animate-spin" />
              ) : (
                <Activity className="size-3" />
              )}
              <span>{testing ? "测速中…" : "线路测速"}</span>
            </button>
          </div>
          <Select
            disabled={busy}
            value={origin}
            onOpenChange={(open) => {
              if (open) void testRoutes(false);
            }}
            onValueChange={(value) => {
              request.current++;
              setLoading(false);
              toggle(false);
              setOrigin(value);
              setModels([]);
            }}
          >
            <SelectTrigger aria-label="线路" className="mt-1 h-8 text-xs">
              {indicator(origin)}
            </SelectTrigger>
            <SelectContent>
              {choices.map((url) => (
                <SelectItem value={url} key={url} textValue={url}>
                  {indicator(url)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="min-w-40 flex-1">
          模型 ID
          <Popover open={open} onOpenChange={toggle}>
            <PopoverAnchor asChild>
              <div className="relative mt-1" ref={anchor}>
                <Input
                  ref={input}
                  role="combobox"
                  aria-label="模型 ID"
                  aria-expanded={open}
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    open && cursor >= 0 ? listId + "-" + cursor : undefined
                  }
                  className="h-8 pr-8"
                  value={query ?? model}
                  placeholder={defaultModel}
                  onFocus={(e) => e.target.select()}
                  onClick={() => {
                    if (!open) {
                      input.current?.select();
                      toggle(true);
                    }
                  }}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setCursor(-1);
                    if (!open) toggle(true);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === "Escape" && open) {
                      e.preventDefault();
                      e.stopPropagation();
                      toggle(false);
                    }
                    if (e.key === "Tab") {
                      commitTypedModel();
                      toggle(false);
                    }
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      if (!open) toggle(true);
                      const next =
                        e.key === "ArrowDown"
                          ? Math.min(options.length - 1, cursor + 1)
                          : Math.max(0, cursor - 1);
                      setCursor(next);
                      document
                        .getElementById(listId + "-" + next)
                        ?.scrollIntoView({ block: "nearest" });
                    }
                    if (e.key === "Enter" && open) {
                      e.preventDefault();
                      const id =
                        options[cursor] ??
                        (options.includes(term) ? term : options[0]);
                      if (id) choose(id);
                    }
                  }}
                />
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="选择模型"
                  title="选择模型"
                  className="absolute right-0 top-0 grid size-8 place-items-center"
                  onClick={() => {
                    input.current?.focus();
                    input.current?.select();
                    toggle(!open);
                  }}
                >
                  {loading ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <ChevronDown size={15} />
                  )}
                </button>
              </div>
            </PopoverAnchor>
            <PopoverContent
              className="w-[var(--radix-popover-trigger-width)] min-w-52 max-h-64 overflow-y-auto p-1 text-xs"
              onOpenAutoFocus={(e) => e.preventDefault()}
              onCloseAutoFocus={(e) => e.preventDefault()}
              onInteractOutside={(e) => {
                if (anchor.current?.contains(e.target as Node)) {
                  e.preventDefault();
                } else {
                  commitTypedModel();
                }
              }}
            >
              <div
                role="listbox"
                id={listId}
                aria-label="可选模型"
                aria-busy={loading}
              >
                {options.map((id, index) => (
                  <button
                    type="button"
                    tabIndex={-1}
                    role="option"
                    key={id}
                    id={listId + "-" + index}
                    aria-selected={id === model}
                    className={
                      "block w-full rounded px-2 py-2 text-left break-all hover:bg-accent " +
                      (index === cursor
                        ? "bg-accent"
                        : id === model
                          ? "text-primary"
                          : "")
                    }
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(id)}
                  >
                    {index === filtered.length ? "使用自定义 ID · " : ""}
                    {id}
                    {id === defaultModel ? " · 默认" : ""}
                  </button>
                ))}
              </div>
              {!options.length && (
                <p className="p-2 text-muted-foreground">
                  {loading ? "正在获取模型…" : "没有匹配的模型"}
                </p>
              )}
            </PopoverContent>
          </Popover>
        </div>
        <label className="min-w-28">
          推理强度
          <select
            className="mt-1 block h-8 w-full rounded border bg-background px-2"
            value={effort}
            onChange={(event) => setEffort(event.target.value)}
          >
            <option value="low">轻度 · low</option>
            <option value="medium">中等 · medium</option>
            <option value="high">高 · high</option>
            <option value="xhigh">极高 · xhigh</option>
          </select>
        </label>
        <Button
          size="sm"
          variant={isDirty ? "default" : "outline"}
          className={
            isDirty
              ? "relative ring-2 ring-orange-500/40"
              : "border-orange-500/40 bg-orange-500/12 font-medium text-orange-700 hover:bg-orange-500/20 hover:text-orange-800 dark:border-orange-400/40 dark:bg-orange-500/15 dark:text-orange-300 dark:hover:bg-orange-500/25"
          }
          disabled={loading}
          title={
            isDirty
              ? "检测到未应用修改，点击写入配置并提示重启客户端"
              : "当前配置已应用；点击可重新写入并刷新"
          }
          onClick={() => void run(true)}
        >
          {busy ? (
            <>
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
              应用中…
            </>
          ) : isDirty ? (
            <>
              <span className="mr-1.5 inline-block size-2 rounded-full bg-white animate-pulse" />
              应用配置
            </>
          ) : (
            "已应用"
          )}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
        {isDirty && (
          <span
            role="status"
            className="font-medium text-orange-700 dark:text-orange-300"
          >
            有未应用修改，请点击「应用配置」写入生效
          </span>
        )}
        {shouldSuggestFasterRoute && fastestHealthyRoute && (
          <button
            type="button"
            className="font-medium text-emerald-700 hover:underline dark:text-emerald-400"
            onClick={() => {
              request.current++;
              setLoading(false);
              toggle(false);
              setOrigin(fastestHealthyRoute.url);
              setModels([]);
            }}
          >
            切到更快线路（{fastestHealthyRoute.url.replace(/^https:\/\//, "")} ·{" "}
            {fastestHealthyRoute.ms} ms）
          </button>
        )}
        {additions.length > 0 && (
          <span role="status" className="break-all text-sky-700 dark:text-sky-300">
            {savedIds.length ? "发现新模型" : "可同步模型"} ·{" "}
            {additions.join("、")}
          </span>
        )}
        {override !== undefined && (
          <button
            type="button"
            className="text-primary"
            onClick={() => setModel(undefined)}
          >
            恢复默认模型 · {defaultModel}
          </button>
        )}
      </div>
      {offline && (
        <p role="status">备用线路暂时无法刷新，仍可使用默认线路或当前线路。</p>
      )}
    </fieldset>
  );
}
