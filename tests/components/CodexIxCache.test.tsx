import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CodexIxQuickSetup } from "@/components/codex/CodexIxQuickSetup";
import { queryClient } from "@/lib/query/queryClient";
import { fetchModelsForConfig } from "@/lib/api/model-fetch";
import { providersApi } from "@/lib/api/providers";
import { parse } from "smol-toml";

vi.mock("@/lib/api/model-fetch", () => ({
  fetchModelsForConfig: vi.fn(async () => [
    { id: "gpt-6.3-astra" },
    { id: "gpt-6.1-terra" },
    { id: "gpt-6-luna" },
    { id: "gpt-4o-audio-preview" },
    { id: "solar" },
  ]),
}));
vi.mock("@/lib/api/providers", () => ({
  providersApi: {
    update: vi.fn(() => new Promise(() => {})),
    switch: vi.fn(async () => ({})),
  },
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  queryClient.clear();
  vi.unstubAllGlobals();
});

it.each([true, false])(
  "keeps all IX choices when applying a default (legacy lock: %s)",
  async (legacyLock) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ routes: [], defaultModel: "gpt-6.2-sol" }),
      })),
    );
    const onApplied = vi.fn();
    render(
      <CodexIxQuickSetup
        currentId="ix"
        providers={{
          ix: {
            id: "ix",
            name: "Test",
            settingsConfig: {
              __ccSwitchProviderType: "ix_gogoai",
              ixDefaultModel: "gpt-6.2-sol",
              ixEffort: "low",
              ixLockSelection: legacyLock,
              modelCatalog: { models: [{ model: "gpt-6.2-sol" }] },
              apiKey: "sk-test-apply",
              auth: { OPENAI_API_KEY: "sk-test-apply" },
            },
          },
        }}
        onApplied={onApplied}
      />,
    );
    await screen.findByText(/发现新模型/);
    const input = screen.getByLabelText("模型 ID");
    fireEvent.change(input, { target: { value: "gpt-5.6-terra" } });
    fireEvent.keyDown(input, { key: "Tab" });
    fireEvent.change(screen.getByLabelText("推理强度"), {
      target: { value: "medium" },
    });
    expect(screen.queryByLabelText("仅向 Codex 提供所选模型和强度")).toBeNull();
    vi.mocked(providersApi.update).mockResolvedValueOnce({ clientConfigChanged: true });
    fireEvent.click(screen.getByText("应用配置"));
    await waitFor(() =>
      expect(onApplied).toHaveBeenCalledWith({
        model: "gpt-5.6-terra",
        effort: "medium",
      }),
    );
    const settings = vi.mocked(providersApi.update).mock.calls.at(-1)![0]
      .settingsConfig;
    expect(settings).toMatchObject({
      ixModel: "gpt-5.6-terra",
      ixEffort: "medium",
    });
    expect(settings).not.toHaveProperty("ixLockSelection");
    expect(settings.modelCatalog.models).toEqual([
      { model: "gpt-5.6-terra" },
      { model: "gpt-6.3-astra" },
      { model: "gpt-6.1-terra" },
      { model: "gpt-6.2-sol" },
    ]);
    expect(parse(settings.config)).toMatchObject({
      model: "gpt-5.6-terra",
      review_model: "gpt-5.6-terra",
      model_reasoning_effort: "medium",
    });
    expect(providersApi.switch).toHaveBeenCalledWith("ix", "codex");
  },
);

it("waits for the initial IX model list when applying before discovery finishes", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      json: async () => ({ routes: [], defaultModel: "gpt-6.2-sol" }),
    })),
  );
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(fetchModelsForConfig).mockImplementationOnce(async () => {
    await pending;
    return [
      { id: "gpt-6.3-astra", ownedBy: null },
      { id: "gpt-6.2-sol", ownedBy: null },
    ];
  });
  const onApplied = vi.fn();
  render(
    <CodexIxQuickSetup
      currentId="ix"
      providers={{
        ix: {
          id: "ix",
          name: "Test",
          settingsConfig: {
            __ccSwitchProviderType: "ix_gogoai",
            ixModel: "gpt-5.6-terra",
            ixEffort: "medium",
            apiKey: "sk-test-loading",
            auth: { OPENAI_API_KEY: "sk-test-loading" },
          },
        },
      }}
      onApplied={onApplied}
    />,
  );
  await waitFor(() => expect(fetchModelsForConfig).toHaveBeenCalledOnce());
  vi.mocked(providersApi.update).mockResolvedValueOnce({ clientConfigChanged: true });
  fireEvent.click(screen.getByText("已应用"));
  expect(onApplied).not.toHaveBeenCalled();
  finish();
  await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
  const settings = vi.mocked(providersApi.update).mock.calls.at(-1)![0]
    .settingsConfig;
  expect(settings.modelCatalog.models).toEqual([
    { model: "gpt-5.6-terra" },
    { model: "gpt-6.3-astra" },
    { model: "gpt-6.2-sol" },
  ]);
  expect(fetchModelsForConfig).toHaveBeenCalledOnce();
});

it("reuses IX routes and model lists but isolates changed keys", async () => {
  const routes = vi.fn(async (_url: string) => ({
    ok: true,
    json: async () => ({ routes: ["https://relay.example.com"] }),
  }));
  vi.stubGlobal("fetch", routes);
  const setup = (apiKey: string) => (
    <CodexIxQuickSetup
      currentId="ix"
      providers={{
        ix: {
          id: "ix",
          name: "Test",
          settingsConfig: {
            __ccSwitchProviderType: "ix_gogoai",
            ixModel: "gpt-6.2-sol",
            modelCatalog: {
              models: [{ model: "gpt-6.2-sol" }, { model: "gpt-6.1-terra" }],
            },
            apiKey,
            auth: { OPENAI_API_KEY: apiKey },
          },
        },
      }}
      onApplied={vi.fn()}
    />
  );
  const { rerender } = render(setup("sk-test-one"));
  const notice = await screen.findByText(/发现新模型/);
  expect(notice.textContent).toContain("gpt-6.3-astra");
  expect(notice.textContent).not.toContain("terra");
  expect((screen.getByLabelText("模型 ID") as HTMLInputElement).value).toBe(
    "gpt-6.2-sol",
  );
  const toggle = () => fireEvent.click(screen.getByLabelText("选择模型"));
  toggle();
  await screen.findByText("gpt-6.3-astra");
  expect(screen.getByText("gpt-6.1-terra")).toBeTruthy();
  expect(screen.queryByText(/luna|audio-preview|solar/)).toBeNull();
  toggle();
  toggle();
  await screen.findByText("gpt-6.3-astra");
  expect(fetchModelsForConfig).toHaveBeenCalledTimes(1);
  rerender(setup("sk-test-two"));
  toggle();
  await waitFor(() => expect(fetchModelsForConfig).toHaveBeenCalledTimes(2));
  expect(queryClient.getQueryData(["ix", "routes"])).toMatchObject({
    routes: ["https://relay.example.com"],
  });
  expect(
    routes.mock.calls.filter(([url]) =>
      String(url).endsWith("/public/codex-routes"),
    ),
  ).toHaveLength(1);
});
