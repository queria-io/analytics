// isolate の中で同時に流す計算のメモリの枠。計算はそれぞれのリクエストの中で流す。
// 待つリクエストは自分のタイマーで枠を見に行き、別のリクエストが解決する Promise を待たない
// (Workers はほかに events の無いリクエストを「応答を返さない」として打ち切る)。
// 計算は waitUntil に渡し、利用者が接続を切ってリクエストが打ち切られても、終わって枠を返すまで流す

/** 枠を取って計算を流し、終わったら返す。枠が空くまで順に待つ */
export type Budget = <T>(
  mb: number,
  run: () => Promise<T>,
  waitUntil?: (p: Promise<unknown>) => void,
) => Promise<T>;

export const memoryBudget = (limitMb: number, pollMs = 20): Budget => {
  let used = 0;
  /** 待っている計算。seen は最後に枠を見に来た時刻で、見に来なくなったもの (打ち切られたリクエスト) は外す */
  const waiting: { mb: number; seen: number }[] = [];
  const stale = pollMs * 50;
  const fits = (mb: number) => used === 0 || used + mb <= limitMb;
  return async (mb, run, waitUntil) => {
    if (waiting.length > 0 || !fits(mb)) {
      const ticket = { mb, seen: Date.now() };
      waiting.push(ticket);
      for (;;) {
        await new Promise((r) => setTimeout(r, pollMs));
        const now = Date.now();
        ticket.seen = now;
        for (let i = waiting.length - 1; i >= 0; i--) {
          if (now - waiting[i].seen > stale) waiting.splice(i, 1);
        }
        // 自分がほかの計算で長く止まって外されていたら、先頭に戻す
        if (!waiting.includes(ticket)) waiting.unshift(ticket);
        // 先に待っているものから入れる。先頭が入らなければ後ろも入れない (大きい計算が待ち続けない)
        if (waiting[0] === ticket && fits(mb)) {
          waiting.shift();
          break;
        }
      }
    }
    used += mb;
    const work = (async () => {
      try {
        return await run();
      } finally {
        used -= mb;
      }
    })();
    waitUntil?.(work.catch(() => {}));
    return work;
  };
};
