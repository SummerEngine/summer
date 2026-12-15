import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthToken, saveUserInfo } from "../auth.js";
import { PACKAGE_ROOT } from "../package-root.js";
import { setSummerDirForTests } from "../store.js";
import { probeOpenEditor } from "../open-editor.js";
import { checkEditorConnection, checkEngineInstall, checkLogin, checkNodeVersion, describeProjectMemory, MIN_NODE_MAJOR } from "./doctor.js";
import type { DoctorCheck } from "./doctor.js";
import type { ProjectMemorySummary } from "../../project-memory/project-memory.js";

vi.mock("../engine-install.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../engine-install.js")>();
  return { ...actual, findEngineBinary: vi.fn(() => null) };
});

vi.mock("../open-editor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../open-editor.js")>(),
  probeOpenEditor: vi.fn(),
}));

import { ENGINE_BINARY_ENV, findEngineBinary } from "../engine-install.js";

const findEngineBinaryMock = vi.mocked(findEngineBinary);

function summarize(checks: DoctorCheck[]) {
  return {
    ok: checks.filter((c) => c.status === "ok").length,
    warnings: checks.filter((c) => c.status === "warning").length,
    failures: checks.filter((c) => c.status === "fail").length,
  };
}

describe("doctor summarization", () => {
  it("counts mixed statuses", () => {
    const summary = summarize([
      { id: "a", label: "A", status: "ok", message: "" },
      { id: "b", label: "B", status: "warning", message: "" },
      { id: "c", label: "C", status: "fail", message: "" },
      { id: "d", label: "D", status: "ok", message: "" },
    ]);
    expect(summary).toEqual({ ok: 2, warnings: 1, failures: 1 });
  });

  it("counts an all-ok run", () => {
    const summary = summarize([
      { id: "a", label: "A", status: "ok", message: "" },
      { id: "b", label: "B", status: "ok", message: "" },
    ]);
    expect(summary).toEqual({ ok: 2, warnings: 0, failures: 0 });
  });

  it("counts an empty check list", () => {
    expect(summarize([])).toEqual({ ok: 0, warnings: 0, failures: 0 });
  });
});

describe("doctor node check", () => {
  it("matches engines.node in package.json", () => {
    const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { engines: { node: string } };
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_MAJOR}`);
  });

  it("fails below Node 22 and passes from 22 up", () => {
    expect(checkNodeVersion("20.19.5")).toMatchObject({ status: "fail", message: "v20.19.5 (need 22+)" });
    expect(checkNodeVersion("22.0.0")).toMatchObject({ status: "ok", message: "v22.0.0" });
    expect(checkNodeVersion("24.22.1").status).toBe("ok");
  });
});

describe("doctor login check", () => {
  let root = "";
  const originalToken = process.env.SUMMER_TOKEN;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "summer-doctor-test-"));
    setSummerDirForTests(join(root, ".summer"));
    delete process.env.SUMMER_TOKEN;
  });

  afterEach(async () => {
    setSummerDirForTests(null);
    if (originalToken === undefined) delete process.env.SUMMER_TOKEN;
    else process.env.SUMMER_TOKEN = originalToken;
    await rm(root, { recursive: true, force: true });
  });

  it("warns when nothing is signed in and says engine tools do not need it", async () => {
    const check = await checkLogin();
    expect(check.status).toBe("warning");
    expect(check.message).toContain("summer login");
    expect(check.message).toContain("engine tools work without");
  });

  it("reports the stored identity when signed in via the file", async () => {
    await saveAuthToken("file-token");
    await saveUserInfo({ id: "user-1", email: "maker@example.com" });
    expect(await checkLogin()).toMatchObject({
      status: "ok",
      message: "maker@example.com",
    });
  });

  it("reports the env source when SUMMER_TOKEN is set, even with a stored login present", async () => {
    await saveAuthToken("file-token");
    await saveUserInfo({ id: "user-1", email: "maker@example.com" });
    process.env.SUMMER_TOKEN = "env-token";
    expect(await checkLogin()).toMatchObject({
      status: "ok",
      message: "token from SUMMER_TOKEN env",
    });
  });

  it("ignores a whitespace-only SUMMER_TOKEN and falls back to the file identity", async () => {
    await saveAuthToken("file-token");
    await saveUserInfo({ id: "user-1", email: "maker@example.com" });
    process.env.SUMMER_TOKEN = "   ";
    expect(await checkLogin()).toMatchObject({
      status: "ok",
      message: "maker@example.com",
    });
  });
});

describe("doctor engine check", () => {
  beforeEach(() => {
    findEngineBinaryMock.mockReset();
    findEngineBinaryMock.mockReturnValue(null);
  });

  it("resolves the binary through the shared engine-install module", () => {
    findEngineBinaryMock.mockReturnValue("/Applications/Summer.app/Contents/MacOS/Summer");
    const check = checkEngineInstall(() => "0.7.0");
    expect(findEngineBinaryMock).toHaveBeenCalledTimes(1);
    expect(check).toMatchObject({
      status: "ok",
      message: "/Applications/Summer.app (0.7.0)",
      details: { path: "/Applications/Summer.app/Contents/MacOS/Summer", version: "0.7.0" },
    });
  });

  it("warns when the engine is older than the summer.games export minimum", () => {
    findEngineBinaryMock.mockReturnValue("/Applications/Summer.app/Contents/MacOS/Summer");
    const check = checkEngineInstall(() => "0.6.0");
    expect(check.status).toBe("warning");
    expect(check.message).toBe(
      "/Applications/Summer.app is 0.6.0; summer.games exports need 0.7.0+ (update: summer install --yes)"
    );
  });

  it("stays ok when this system cannot read the version", () => {
    findEngineBinaryMock.mockReturnValue("/opt/summer/summer-linux-x86_64");
    expect(checkEngineInstall(() => null)).toMatchObject({ status: "ok", message: "/opt/summer/summer-linux-x86_64" });
  });

  it("points at SUMMER_ENGINE_BINARY when no binary is found", () => {
    const check = checkEngineInstall();
    expect(check.status).toBe("warning");
    expect(check.message).toContain("summer install");
    expect(check.message).toContain(ENGINE_BINARY_ENV);
    expect(ENGINE_BINARY_ENV).toBe("SUMMER_ENGINE_BINARY");
  });
});

describe("doctor editor connection", () => {
  beforeEach(() => {
    for (const key of ["SUMMER_SURFACE", "SUMMER_ENGINE_INSTANCE_ID", "SUMMER_ENGINE_STATE_DIR", "SUMMER_BIN", "SUMMER_ENGINE_BINARY", "SUMMER_HEADLESS_ROUTING"]) {
      vi.stubEnv(key, undefined);
    }
    findEngineBinaryMock.mockReturnValue(null);
    vi.mocked(probeOpenEditor).mockResolvedValue({ port: 42371 });
  });

  afterEach(() => vi.unstubAllEnvs());

  it("reports the live editor port without assuming a legacy install, version or open project", async () => {
    const checks = await checkEditorConnection(true, {});
    expect(checks.find(c => c.id === "engine-install")).toMatchObject({ status: "ok", label: "Summer Editor" });
    const api = checks.find(c => c.id === "local-api");
    expect(api?.status).toBe("ok");
    expect(api?.details).toEqual({ port: 42371 });
    expect(api?.message).toContain("42371");
    expect(api?.message).toContain("editor_help");
    expect(api?.message).toContain("editor_exec");
    expect(checks.find(c => c.id === "project-memory")?.message).not.toContain("no project open");
  });

  it("preserves the debug report's own connection even when an unrelated editor is available", async () => {
    const reportEngine = { port: 48201, version: "0.8.8", projectPath: join(homedir(), "example") };
    const checks = await checkEditorConnection(true, { reportEngine });
    expect(checks.find(c => c.id === "local-api")?.details).toEqual(reportEngine);
    expect(checks.find(c => c.id === "project-memory")?.details?.projectPath).toBe(reportEngine.projectPath);
    const offline = await checkEditorConnection(true, { reportEngine: null });
    expect(offline.find(c => c.id === "local-api")?.status).toBe("warning");
  });

  it.each([
    ["SUMMER_SURFACE", "v3"],
    ["SUMMER_ENGINE_INSTANCE_ID", "pinned"],
    ["SUMMER_ENGINE_STATE_DIR", join(homedir(), "legacy")],
    ["SUMMER_BIN", "custom-engine"],
    ["SUMMER_ENGINE_BINARY", "custom-engine"],
    ["SUMMER_HEADLESS_ROUTING", "1"],
  ])("honors the legacy selection in %s", async (key, value) => {
    vi.stubEnv(key, value);
    const checks = await checkEditorConnection(true, {});
    expect(checks.find(c => c.id === "local-api")?.status).toBe("warning");
  });

  it("never advertises unavailable editor tools or an unreachable bridge", async () => {
    const restricted = await checkEditorConnection(false, {});
    const assets = await checkEditorConnection(true, { profile: "assets" });
    vi.mocked(probeOpenEditor).mockResolvedValue(undefined);
    const disconnected = await checkEditorConnection(true, {});
    for (const checks of [restricted, assets, disconnected]) {
      expect(checks.find(c => c.id === "local-api")?.status).toBe("warning");
    }
  });
});

describe("doctor project-memory line", () => {
  const base: ProjectMemorySummary = {
    present: true,
    root: ".summer",
    pin: null,
    canonical: { gameSoul: null, artBible: null, audioBible: null, buildPlan: null, legacyVoiceCast: null },
    structured: { present: false, indexPresent: false, fileCount: 0, lockedCount: 0, files: [], truncated: false },
    files: [],
    guidance: "",
  };

  it("counts the template pin as memory next to the Markdown files (E2E F-17)", () => {
    expect(describeProjectMemory(base)).toBe("0 files, 0 memory, 0 locked, no pin");
    expect(
      describeProjectMemory({
        ...base,
        pin: {
          path: ".summer/project.json",
          template: {
            id: "template/2d-platformer",
            version: "1.0.0",
            repo: "https://github.com/SummerEngine/template-2d-platformer",
            commit: "66fc71b8edcd1c7023b890c7c0ef7cc55d80748e",
            tree_digest: "76ac4aee9a8a9d4d9ced0a3bc7b0cab76a4fc6eefd04403df967890c05a34c6c",
          },
          toolkit_version: "2.8.2",
          engine_version: null,
          created_at: "2026-09-03T16:45:18.505Z",
        },
      })
    ).toBe("0 files, 0 memory, 0 locked, pin template/2d-platformer@1.0.0 (66fc71b8edcd)");
    expect(describeProjectMemory({ ...base, pinError: "bad json" })).toBe("0 files, 0 memory, 0 locked, pin unreadable (bad json)");
  });
});
