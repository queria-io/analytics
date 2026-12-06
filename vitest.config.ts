import { defineConfig } from "vitest/config";

// 入口の振る舞いは Worker の外 (Node) で試す。道路網は test/fixture.ts の手元の網を渡す
export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
});
