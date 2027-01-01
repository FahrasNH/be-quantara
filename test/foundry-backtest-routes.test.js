"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const createRouter = require("../src/modules/backtest/routes/backtest");
const history = require("../src/modules/backtest/services/BacktestHistoryService");
const jobs = require("../src/modules/backtest/services/BacktestJobService");

test("Foundry catalog, presets and queued jobs use only the fixed profile", async (t) => {
  const strategyKey = "AF_BOS_DISPLACEMENT";
  const parameters = { capital: 1000, profileId: "AF-BOS-D1-H4-R1" };
  const retired = ["SMART_MONEY_CONCEPTS", "WYCKOFF", "VOLUME_SPREAD_ANALYSIS", "AF_SMC", "AF_VSA", "AF_WYCKOFF"];
  t.mock.method(history, "getPresets", async () => [
    { id: 1, strategyKey, parameters },
    { id: 2, strategyKey: "WYCKOFF", parameters: {} },
    { id: 3, strategyKey, parameters: { afActiveVoters: ["AF_VSA"] } },
  ]);
  const save = t.mock.method(history, "savePreset", async () => ({}));
  const enqueue = t.mock.method(jobs, "createJob", () => "foundry-job");
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.userId = "test-user"; next(); });
  app.use(createRouter({ SYMBOLS_LIST: ["BTCUSDT"] }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => server.once("listening", resolve).once("error", reject));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const post = (path, data) => fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
  });

  const { strategies } = await (await fetch(url + "/strategies")).json();
  assert.deepEqual(strategies.filter(s => s.type === "custom").map(s => s.presetId), [1]);
  assert.deepEqual(strategies.find(s => s.id === strategyKey).defaults, parameters);
  assert.ok(!strategies.some(s => retired.includes(s.key)));
  const request = { symbol: "BTCUSDT", strategy_key: strategyKey, parameters };
  for (const key of retired) {
    assert.equal((await post("/run-real", { ...request, strategy_key: key })).status, 400);
    assert.equal((await post("/strategies/import", { strategyKey: key, json: {} })).status, 400);
    assert.equal((await post("/strategies/presets", { strategyKey: key, name: "old", parameters: {} })).status, 400);
  }
  for (const override of [
    { symbol: "ETHUSDT" }, { grok_gate: true }, { parameters: { profileId: "old" } },
    { parameters: { selectedComponents: ["WYCKOFF"] } }, { parameters: { afActiveVoters: ["SMC"] } },
  ]) {
    assert.equal((await post("/run-real", { ...request, ...override })).status, 400);
  }
  assert.equal(save.mock.callCount(), 0);
  assert.equal(enqueue.mock.callCount(), 0);
  assert.equal((await post("/run-real", request)).status, 200);
  assert.equal(enqueue.mock.callCount(), 1);
  const [, job] = enqueue.mock.calls[0].arguments;
  assert.equal(job.strategyKey, strategyKey);
  assert.equal(job.capital, 1000);
  assert.deepEqual(job.parameters, parameters);
});
