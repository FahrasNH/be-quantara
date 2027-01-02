"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  inversePnlBtc,
  inverseFeeBtc,
  inverseRiskQuantityUsd,
  inverseMarginBtc,
} = require("../src/core/execution-engine/coinMargin");
const BitgetClient = require("../src/infrastructure/exchange/BitgetClient");
const AccountCoordinator = require("../src/modules/trading/domain/AccountCoordinator");

test("Coin-M inverse PnL is BTC-settled and directionally correct", () => {
  const long = inversePnlBtc("LONG", 100_000, 110_000, 1_000);
  const short = inversePnlBtc("SHORT", 100_000, 110_000, 1_000);
  assert.ok(long > 0);
  assert.ok(short < 0);
  assert.ok(Math.abs(long + short) < 1e-15);
  assert.equal(inverseFeeBtc(100_000, 1_000, 0.0006), 0.000006);
});

test("Coin-M risk sizing and margin use USD quantity with BTC ledger", () => {
  const qty = inverseRiskQuantityUsd(0.0001, 100_000, 98_000);
  assert.ok(qty > 0);
  assert.ok(Math.abs(inverseMarginBtc(100_000, qty, 2) - qty / 100_000 / 2) < 1e-15);
});

test("Bitget logical BTCUSDT maps only to UTA Coin-M BTCUSD_CM", () => {
  const client = Object.create(BitgetClient.prototype);
  client.marginPolicy = { marginModel: "coin_m", exchangeSymbol: "BTCUSD_CM", ccxtSymbol: "BTC/USD:BTC" };
  assert.equal(client._rawMarketSymbol("BTCUSDT"), "BTCUSD_CM");
  assert.equal(client._rawMarketSymbol("BTC/USD:BTC"), "BTCUSD_CM");
  assert.equal(client._marketSymbol("BTCUSDT"), "BTC/USD:BTC");
});

test("Coin-M account gate converts USD input to BTC before reserving", () => {
  const coordinator = new AccountCoordinator({ userId: "coin-m-test", maxAccountUtilization: 0.8 });
  coordinator.setMarginContext({
    marginModel: "coin_m",
    marginUnit: "BTC",
    capitalInputUnit: "USD",
    referencePrice: 100_000,
  });
  coordinator.setAccountEquity(0.01, { unit: "BTC" });
  const verdict = coordinator.canStartBot({ capital: 500, capitalUnit: "USD" });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.requiredMargin, 0.005);
  coordinator.reserveGroup("coin-m-test", "BTCUSDT", ["A", "B"], 500, { capitalUnit: "USD" });
  assert.equal(coordinator.committedMargin(), 0.005);
  assert.equal(coordinator.snapshot().marginUnit, "BTC");
});
