import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLog, logOptionsFromEnv } from "../src/logger.mjs";

describe("logger (LOG_ENABLED / LOG_LEVEL)", () => {
  const capture = (opts) => {
    const lines = [];
    return { lines, log: createLog({ ...opts, write: (l) => lines.push(JSON.parse(l)) }) };
  };

  it("writes JSON lines with time, service and level, from the configured level up", () => {
    const { lines, log } = capture({ level: "warn" });
    log({ level: "info", msg: "dropped" });
    log({ level: "warn", msg: "kept", n: 1 });
    log({ level: "error", msg: "kept too" });
    assert.deepEqual(
      lines.map((l) => l.msg),
      ["kept", "kept too"],
    );
    assert.equal(lines[0].service, "oidc-gateway");
    assert.equal(lines[0].n, 1);
    assert.ok(!Number.isNaN(Date.parse(lines[0].time)));
  });

  it("treats a missing level as info and can be switched off", () => {
    const { lines, log } = capture({ level: "info" });
    log({ msg: "no level" });
    assert.equal(lines[0].level, "info");
    const off = capture({ enabled: false });
    off.log({ level: "fatal", msg: "x" });
    assert.equal(off.lines.length, 0);
  });

  it("reads the environment", () => {
    assert.deepEqual(logOptionsFromEnv({}), { enabled: true, level: "info" });
    assert.deepEqual(logOptionsFromEnv({ LOG_ENABLED: "false", LOG_LEVEL: "ERROR" }), { enabled: false, level: "error" });
    assert.deepEqual(logOptionsFromEnv({ LOG_ENABLED: "0", LOG_LEVEL: "verbose" }), { enabled: false, level: "info" });
  });
});
