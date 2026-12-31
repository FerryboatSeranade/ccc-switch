import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AutoUpdatePrompt } from "@/components/AutoUpdatePrompt";

const update = vi.hoisted(() => ({
  hasUpdate: false,
  updateInfo: null as {
    currentVersion: string;
    availableVersion: string;
    notes?: string;
    downloadUrl?: string;
  } | null,
  isDismissed: false,
  dismissUpdate: vi.fn(),
  isDismissedForSession: false,
  dismissForSession: vi.fn(),
  isPortable: false,
  readyUpdate: null as { version: string } | null,
  routingInUse: false,
  refreshAutoUpdate: vi.fn(async () => {}),
  resetDismiss: vi.fn(),
}));

const api = vi.hoisted(() => ({
  installUpdateAndRestart: vi.fn(async () => true),
  openExternal: vi.fn(async () => {}),
  openPortableUpdateDownload: vi.fn(async () => {}),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { version?: string; percent?: number }) =>
      options?.version
        ? `${key}:${options.version}`
        : options?.percent !== undefined
          ? `${key}:${options.percent}`
          : key,
  }),
}));

vi.mock("@/contexts/UpdateContext", () => ({
  useUpdate: () => update,
}));

vi.mock("@/lib/api", () => ({
  settingsApi: api,
}));

const DISMISSED_KEY = "ccswitch:autoUpdate:promptDismissedVersion";

describe("AutoUpdatePrompt", () => {
  beforeEach(() => {
    localStorage.clear();
    update.hasUpdate = false;
    update.updateInfo = null;
    update.isDismissed = false;
    update.isDismissedForSession = false;
    update.isPortable = false;
    update.readyUpdate = null;
    update.routingInUse = false;
    api.installUpdateAndRestart.mockClear();
    api.openExternal.mockClear();
    api.openPortableUpdateDownload.mockClear();
    update.refreshAutoUpdate.mockClear();
    update.dismissUpdate.mockClear();
    update.dismissForSession.mockClear();
  });

  it("renders nothing when there is no available or ready update", () => {
    const { container } = render(<AutoUpdatePrompt />);
    expect(container).toBeEmptyDOMElement();
  });

  it("asks before installing and warns when routing is in use", () => {
    update.readyUpdate = { version: "4.1.0" };
    update.routingInUse = true;
    render(<AutoUpdatePrompt />);

    expect(screen.getByText("autoUpdate.readyTitle:4.1.0")).toBeInTheDocument();
    expect(screen.getByText("autoUpdate.readyBodyRouting")).toBeInTheDocument();
    expect(api.installUpdateAndRestart).not.toHaveBeenCalled();
  });

  it("installs only when the user confirms", async () => {
    update.readyUpdate = { version: "4.1.0" };
    render(<AutoUpdatePrompt />);

    await userEvent.click(screen.getByText("autoUpdate.installNow"));
    expect(api.installUpdateAndRestart).toHaveBeenCalledTimes(1);
  });

  it("'Later' hides the prompt for that version and remembers it", async () => {
    update.readyUpdate = { version: "4.1.0" };
    const { container, rerender } = render(<AutoUpdatePrompt />);

    await userEvent.click(screen.getByText("autoUpdate.later"));
    expect(container).toBeEmptyDOMElement();
    expect(localStorage.getItem(DISMISSED_KEY)).toBe("4.1.0");

    // 之后下好了更新的版本，照样再问
    update.readyUpdate = { version: "4.1.1" };
    rerender(<AutoUpdatePrompt />);
    await waitFor(() =>
      expect(
        screen.getByText("autoUpdate.readyTitle:4.1.1"),
      ).toBeInTheDocument(),
    );
  });

  it("proactively prompts on available update with update, fallback release link, remind later, and skip", async () => {
    update.hasUpdate = true;
    update.updateInfo = {
      currentVersion: "4.0.65",
      availableVersion: "4.0.66",
      notes: "Fix Codex official login residual",
      downloadUrl: "https://github.com/FerryboatSeranade/ccc-switch/releases/tag/v4.0.66",
    };

    render(<AutoUpdatePrompt />);

    expect(
      screen.getByText("autoUpdate.availableTitle:4.0.66"),
    ).toBeInTheDocument();
    expect(screen.getByText("v4.0.65 → v4.0.66")).toBeInTheDocument();
    expect(
      screen.getByText("Fix Codex official login residual"),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByText("autoUpdate.openReleasePage"));
    expect(api.openExternal).toHaveBeenCalledWith(
      "https://github.com/FerryboatSeranade/ccc-switch/releases/tag/v4.0.66",
    );

    await userEvent.click(screen.getByText("autoUpdate.remindLater"));
    expect(update.dismissForSession).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByText("autoUpdate.skipVersion"));
    expect(update.dismissUpdate).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByText("autoUpdate.updateNow"));
    expect(api.installUpdateAndRestart).toHaveBeenCalledTimes(1);
  });

  it("hides proactive prompt when skipped or dismissed for session", () => {
    update.hasUpdate = true;
    update.updateInfo = {
      currentVersion: "4.0.65",
      availableVersion: "4.0.66",
    };
    update.isDismissed = true;
    const { container } = render(<AutoUpdatePrompt />);
    expect(container).toBeEmptyDOMElement();
  });
});
