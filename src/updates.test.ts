import { beforeEach, describe, expect, it, vi } from "vitest";

const check = vi.fn();
const relaunch = vi.fn();
let finishCommand: () => void;
vi.mock("@tauri-apps/plugin-updater", () => ({ check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {}, invoke: () => new Promise<void>((r) => (finishCommand = r)) }));

const found = (over = {}) => ({ version: "9.0.0", close: async () => {}, download: vi.fn(async () => {}), install: vi.fn(async () => {}), ...over });

beforeEach(() => {
  vi.resetModules();
  check.mockReset();
  relaunch.mockReset();
});

describe("updates", () => {
  it("finds nothing, then a version, and shares a check already running", async () => {
    const u = await import("./updates");
    check.mockResolvedValueOnce(null);
    expect(await u.checkForUpdate()).toBe(false);
    check.mockResolvedValueOnce(found());
    expect(await Promise.all([u.checkForUpdate(), u.checkForUpdate()])).toEqual([true, true]);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("only installs what was downloaded, and waits for a running command", async () => {
    const u = await import("./updates");
    const { api } = await import("./api");
    const update = found();
    check.mockResolvedValue(update);
    await u.checkForUpdate();
    await u.restartIntoUpdate();
    expect(update.install).not.toHaveBeenCalled();

    await u.downloadUpdate();
    const push = api.push("/repo", false, { id: "push", onProgress: () => {} });
    const restart = u.restartIntoUpdate();
    await new Promise((r) => setTimeout(r));
    expect(update.install).not.toHaveBeenCalled();
    finishCommand();
    await push;
    await restart;
    expect(update.install).toHaveBeenCalledOnce();
    expect(relaunch).toHaveBeenCalledOnce();
  });

  it("keeps the update being downloaded if a check ends meanwhile", async () => {
    const u = await import("./updates");
    const [first, second] = [found(), found({ version: "9.0.1" })];
    check.mockResolvedValueOnce(first);
    await u.checkForUpdate();
    let answer!: (v: unknown) => void;
    check.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const late = u.checkForUpdate();
    await u.downloadUpdate();
    answer(second);
    expect(await late).toBe(true);
    await u.restartIntoUpdate();
    expect([first.install.mock.calls.length, second.install.mock.calls.length]).toEqual([1, 0]);
  });

  it("can be tried again after a failed download", async () => {
    const u = await import("./updates");
    const update = found({ download: vi.fn().mockRejectedValueOnce("signature").mockResolvedValueOnce(undefined) });
    check.mockResolvedValue(update);
    await u.checkForUpdate();
    await expect(u.downloadUpdate()).rejects.toBe("signature");
    await u.restartIntoUpdate();
    expect(update.install).not.toHaveBeenCalled();
    await u.downloadUpdate();
    await u.restartIntoUpdate();
    expect(update.install).toHaveBeenCalledOnce();
  });

  it("looks on start, every hour and on coming back to the window after one", async () => {
    // Before there is a window: what it imports must not take this for a browser.
    const u = await import("./updates");
    vi.useFakeTimers({ now: 1e12 });
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    try {
      let wanted = true;
      check.mockResolvedValue(null);
      const stop = u.watchForUpdates(() => wanted);
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      // Looked at again before the hour: nothing to ask yet.
      window.dispatchEvent(new Event("focus"));
      expect(check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(check).toHaveBeenCalledTimes(2);
      // The computer slept through two hours: the first look at the window asks.
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      window.dispatchEvent(new Event("focus"));
      expect(check).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(0);

      // Without a connection it isn't asked again at every look, but an hour later.
      check.mockRejectedValue("offline");
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(check).toHaveBeenCalledTimes(4);
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(check).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(check).toHaveBeenCalledTimes(5);

      // Turned off in Settings, and then closed.
      wanted = false;
      await vi.advanceTimersByTimeAsync(3 * 3_600_000);
      expect(check).toHaveBeenCalledTimes(5);
      wanted = true;
      stop();
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(3 * 3_600_000);
      expect(check).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("knows when an hour has passed and how much is downloaded", async () => {
    const u = await import("./updates");
    expect([u.dueForCheck(0, 1e13), u.dueForCheck(1000, 2000), u.dueForCheck(0, 3_600_000), u.dueForCheck(1, 3_600_000)]).toEqual([true, false, true, false]);
    expect([u.percentOf(50, 200), u.percentOf(300, 200), u.percentOf(5, undefined)]).toEqual([25, 100, null]);
  });
});
