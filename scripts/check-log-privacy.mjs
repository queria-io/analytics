import assert from "node:assert/strict";
import config from "../cloudflare.config.ts";
for (const mode of [undefined, "stg"]) {
  const { worker } = await config({ mode });
  assert.equal(worker.observability.redactQueryString, true);
  assert.equal(worker.observability.logs.invocationLogs, false);
}
