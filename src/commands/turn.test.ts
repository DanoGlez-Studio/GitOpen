import { expect, it, vi } from "vitest";
import { Turn } from "./turn";

const never = () => new Promise<void>(() => {});

it("starts nothing else until the work ends, even if it fails", async () => {
  const turn = new Turn();
  let end = () => {};
  const first = turn.take(() => new Promise<void>((_, reject) => (end = () => reject(new Error("no")))));
  const second = vi.fn();
  await turn.take(second);
  expect(second).not.toHaveBeenCalled();
  end();
  await expect(first).rejects.toThrow("no");
  await turn.take(second);
  expect(second).toHaveBeenCalledOnce();
});

it("is free once released, while the first is still reading the repository again", async () => {
  const turn = new Turn();
  const first = turn.take(never);
  turn.release();
  expect(turn.taken).toBe(false);
  const second = turn.take(never);
  // The end of the first doesn't free the second.
  await first;
  expect(turn.taken).toBe(true);
  turn.release();
  await second;
});
