import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Progress, Task } from "./api";
import { CommandError } from "./errors";
import { setLanguage } from "./i18n";
import * as o from "./operations";

const cancel = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>());
vi.mock("./api", () => ({ api: { cancel } }));

const at = (over: Partial<Progress>): Progress => ({ phase: "Receiving objects", percent: null, count: 0, transfer: null, cancellable: true, ...over });

/** A command that ends when told to, as git does: cancelling it makes it fail. */
function command() {
  let task!: Task, finish!: (v: string) => void, fail!: (e: unknown) => void;
  const work = vi.fn((given: Task) => {
    task = given;
    return new Promise<string>((resolve, reject) => ([finish, fail] = [resolve, reject]));
  });
  return { work, id: () => task.id, finish: (v: string) => finish(v), stop: () => fail(new CommandError("cancelled")) };
}

const tick = () => new Promise((r) => setTimeout(r));

beforeEach(() => {
  cancel.mockReset().mockResolvedValue(true);
  setLanguage("es");
});

describe("operations", () => {
  it("cancels what is running, and says so to whoever waits for it", async () => {
    const push = command();
    const done = o.follow("/repo", "Subiendo…", push.work);
    await tick();
    await o.cancelOperation("/other");
    expect(cancel).not.toHaveBeenCalled();
    await o.cancelOperation("/repo");
    await o.cancelOperation("/repo");
    expect(cancel.mock.calls).toEqual([[push.id()]]);
    push.stop();
    const error = await done.catch((e) => e);
    expect([o.isCancelled(error), o.isCancelled(new CommandError("cancelledLeftovers"))]).toEqual([true, false]);
  });

  it("can be asked again if it was at a step that can't be cancelled", async () => {
    const pull = command();
    const done = o.follow("/repo", "", pull.work);
    await tick();
    cancel.mockResolvedValue(false);
    await o.cancelOperation("/repo");
    await o.cancelOperation("/repo");
    expect(cancel).toHaveBeenCalledTimes(2);
    pull.finish("ok");
    expect(await done).toBe("ok");
  });

  it("stops the automatic fetch before starting something for the user", async () => {
    const [auto, pull, other] = [command(), command(), command()];
    const quiet = o.inBackground("/repo", auto.work).catch((e) => e);
    expect(o.isInBackground("/repo")).toBe(true);
    // In another repository they don't get in each other's way.
    const elsewhere = o.follow("/other", "", other.work);
    await tick();
    expect([other.work.mock.calls.length, cancel.mock.calls.length]).toEqual([1, 0]);

    const done = o.follow("/repo", "", pull.work);
    await tick();
    expect(cancel.mock.calls).toEqual([[auto.id()]]);
    expect(pull.work).not.toHaveBeenCalled();
    auto.stop();
    expect(o.isCancelled(await quiet)).toBe(true);
    await tick();
    expect(pull.work).toHaveBeenCalledOnce();
    expect(o.isInBackground("/repo")).toBe(false);
    pull.finish("");
    other.finish("");
    await Promise.all([done, elsewhere]);
  });

  it("doesn't start if it is cancelled while the automatic fetch ends", async () => {
    const [auto, push] = [command(), command()];
    o.inBackground("/repo", auto.work).catch(() => {});
    const done = o.follow("/repo", "", push.work).catch((e) => e);
    await o.cancelOperation("/repo");
    auto.stop();
    expect(o.isCancelled(await done)).toBe(true);
    expect(push.work).not.toHaveBeenCalled();
  });

  it("tells how far along it is in the user's language, or in git's", () => {
    const texts = [at({ percent: 45 }), at({ phase: "Enumerating objects", count: 12345 }), at({ phase: "Delta islands", percent: 5 }), at({ phase: "" }), null].map(o.progressText);
    expect(texts).toEqual(["Recibiendo objetos: 45 %", "Buscando objetos: 12.345", "Delta islands: 5 %", null, null]);
  });
});
