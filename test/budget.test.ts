import { describe, expect, it } from "vitest";
import { memoryBudget } from "../src/budget";

/** 外から終わらせられる計算 */
const job = () => {
  let finish = () => {};
  const done = new Promise<void>((r) => (finish = r));
  return { run: () => done, finish };
};
const POLL_MS = 1;
/** 待っている計算が枠を見に行けるだけ待つ */
const tick = () => new Promise((r) => setTimeout(r, POLL_MS * 10));

describe("memoryBudget", () => {
  it("runs what fits at once and makes the rest wait in order", async () => {
    const budget = memoryBudget(100, POLL_MS);
    const started: string[] = [];
    const [a, b, c] = [job(), job(), job()];
    const run = (name: string, mb: number, j: ReturnType<typeof job>) =>
      budget(mb, () => (started.push(name), j.run()));
    const all = [run("car", 60, a), run("walk", 30, b), run("car2", 60, c)];
    await tick();
    expect(started).toEqual(["car", "walk"]);
    b.finish();
    await tick();
    expect(started).toEqual(["car", "walk"]);
    a.finish();
    await tick();
    expect(started).toEqual(["car", "walk", "car2"]);
    c.finish();
    await Promise.all(all);
  });

  it("runs a job larger than the limit alone, and frees the room when it fails", async () => {
    const budget = memoryBudget(50, POLL_MS);
    await expect(budget(80, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    await expect(budget(80, async () => "ok")).resolves.toBe("ok");
  });

  it("passes the job to waitUntil so that it frees the room after a canceled request", async () => {
    const budget = memoryBudget(100, POLL_MS);
    const kept: Promise<unknown>[] = [];
    const a = job();
    const first = budget(80, a.run, (p) => kept.push(p));
    expect(kept).toHaveLength(1);
    a.finish();
    await Promise.all([first, ...kept]);
    let ran = false;
    await budget(80, async () => (ran = true));
    expect(ran).toBe(true);
  });
});
