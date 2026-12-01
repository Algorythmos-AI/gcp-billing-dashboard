import { test } from "node:test";
import assert from "node:assert/strict";
import { sqlState } from "../lib/resources.js";

const inst = (state, policy) => ({ state, settings: { activationPolicy: policy } });
test("a stopped database (v1 API: RUNNABLE + NEVER) reads as off", () => assert.equal(sqlState(inst("RUNNABLE", "NEVER")), "off"));
test("a running database reads as on", () => assert.equal(sqlState(inst("RUNNABLE", "ALWAYS")), "on"));
test("an unfinished operation means it is changing", () => {
  assert.equal(sqlState(inst("RUNNABLE", "NEVER"), [{ status: "RUNNING" }]), "busy");
  assert.equal(sqlState(inst("RUNNABLE", "ALWAYS"), [{ status: "PENDING" }, { status: "DONE" }]), "busy");
});
test("finished operations don't count", () => assert.equal(sqlState(inst("RUNNABLE", "ALWAYS"), [{ status: "DONE" }]), "on"));
test("maintenance is changing; suspended or failed needs a human", () => {
  assert.equal(sqlState(inst("MAINTENANCE", "ALWAYS")), "busy");
  assert.equal(sqlState(inst("SUSPENDED", "ALWAYS")), "other");
  assert.equal(sqlState(inst("FAILED", "NEVER")), "other");
});
