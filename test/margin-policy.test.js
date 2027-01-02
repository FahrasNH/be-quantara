"use strict";

const assert = require("assert");
const BitgetClient = require("../src/infrastructure/exchange/BitgetClient");
const {
  getMarginPolicy,
  BITGET_BTC_COLLATERAL_POLICY,
  USDT_MARGIN_POLICY,
} = require("../src/config/marginPolicy");

function fakeClient(apiKey, request) {
  const client = Object.create(BitgetClient.prototype);
  client.exchange = { apiKey, request };
  return client;
}

async function main() {
  assert.strictEqual(getMarginPolicy("bitget"), BITGET_BTC_COLLATERAL_POLICY);
  assert.strictEqual(getMarginPolicy("binance"), USDT_MARGIN_POLICY);
  assert.deepStrictEqual(BITGET_BTC_COLLATERAL_POLICY.requiredCollateralCoins, ["BTC", "USDT"]);

  // Advanced + custom BTC/USDT: no mutating API call is necessary.
  const calls = [];
  const ready = fakeClient("margin-policy-ready", async (path, api, method, params) => {
    calls.push({ path, api, method, params });
    if (path === "v3/account/settings") {
      return { code: "00000", data: { accountLevel: "advanced", assetMode: "multi_assets" } };
    }
    return { code: "00000", data: { collateralType: "custom", collateralCoins: "BTC,USDT" } };
  });
  const readyPolicy = await ready.ensureBtcCollateral();
  assert.strictEqual(readyPolicy.collateralCoin, "BTC");
  assert.strictEqual(calls.some((c) => c.path === "v3/account/set-collateral-type"), false);

  // Advanced + custom USDT only: enable BTC and keep USDT as settlement collateral.
  let collateralCoins = "USDT";
  const enableCalls = [];
  const enable = fakeClient("margin-policy-enable", async (path, api, method, params) => {
    enableCalls.push({ path, api, method, params });
    if (path === "v3/account/settings") {
      return { code: "00000", data: { accountLevel: "advanced", assetMode: "multi_assets" } };
    }
    if (path === "v3/account/set-collateral-type") {
      collateralCoins = params.collateralCoins;
      return { code: "00000", data: {} };
    }
    return { code: "00000", data: { collateralType: "custom", collateralCoins } };
  });
  const enabledPolicy = await enable.ensureBtcCollateral();
  assert.deepStrictEqual(enabledPolicy.activeCollateralCoins.sort(), ["BTC", "USDT"]);
  const setCall = enableCalls.find((c) => c.path === "v3/account/set-collateral-type");
  assert.strictEqual(setCall.method, "POST");
  assert.deepStrictEqual(setCall.params, { collateralType: "custom", collateralCoins: "BTC,USDT" });

  // Basic/single-asset accounts fail closed; the app must not silently switch
  // account mode while a live bot is being started.
  const basic = fakeClient("margin-policy-basic", async () => ({
    code: "00000",
    data: { accountLevel: "basic", assetMode: "single_asset" },
  }));
  await assert.rejects(
    () => basic.ensureBtcCollateral(),
    (err) => err.code === "BTC_COLLATERAL_NOT_READY" && /Advanced \/ Multi-Asset/i.test(err.message),
  );

  // Multi-Asset balance sizing uses cross-available margin and adjusted equity,
  // not CCXT's maxTransferOut/free value.
  const balanceClient = fakeClient("margin-policy-balance", async () => ({}));
  balanceClient.exchange.fetchBalance = async () => ({
    info: {
      data: [{
        marginCoin: "USDT",
        crossedMaxAvailable: "42.5",
        maxTransferOut: "9.1",
        accountEquity: "125.75",
        btcEquity: "0.0021",
        unrealizedPL: "-1.25",
      }],
    },
  });
  const balance = await balanceClient.getBalance("USDT");
  assert.strictEqual(balance.available, 42.5);
  assert.strictEqual(balance.equity, 125.75);
  assert.strictEqual(balance.adjustedEquity, 125.75);
  assert.strictEqual(balance.collateralCoin, "BTC");
  assert.strictEqual(balance.btcEquity, 0.0021);

  console.log("✅ margin-policy: all tests passed");
}

main().catch((err) => {
  console.error("❌ margin-policy:", err);
  process.exitCode = 1;
});
