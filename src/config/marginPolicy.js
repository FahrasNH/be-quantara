// ─────────────────────────────────────────────────────────────────────────────
// marginPolicy.js — the account/contract contract shared by live, dry-run and
// backtest. Bitget BTC is intentionally modelled as the UTA Coin-M contract,
// not as BTC collateral on a USDT-M contract.
//
// Logical symbol remains BTCUSDT throughout the product (DB, strategy registry,
// UI and historical data). The Bitget adapter maps it to BTCUSD_CM at the
// exchange boundary. This keeps existing strategy identity/history stable while
// making the settlement and accounting currency unambiguous.
// ─────────────────────────────────────────────────────────────────────────────

const BITGET_COIN_M_POLICY = Object.freeze({
  exchange: "bitget",
  accountMode: "uta",
  productType: "COIN-FUTURES",
  settlementCoin: "BTC",
  collateralCoin: "BTC",
  collateralType: "coin_m",
  marginModel: "coin_m",
  marginMode: "crossed",
  logicalSymbol: "BTCUSDT",
  exchangeSymbol: "BTCUSD_CM",
  ccxtSymbol: "BTC/USD:BTC",
  baseCoin: "BTC",
  quoteCoin: "USD",
  marginUnit: "BTC",
  quantityUnit: "USD",
  pnlCurrency: "BTC",
  requiredAccountLevel: "advanced",
  requiredAssetMode: "multi_assets",
  // Kept as BTC+USDT for compatibility with legacy account-settings displays;
  // Coin-M order sizing/settlement itself is strictly BTC and never sends USDT
  // to the COIN-FUTURES endpoint.
  requiredCollateralCoins: Object.freeze(["BTC", "USDT"]),
  supportsPresetTPSL: false,
});

// Backwards-compatible export name. Existing imports can continue to resolve
// the policy, but its semantics are now true Coin-M BTC settlement.
const BITGET_BTC_COLLATERAL_POLICY = BITGET_COIN_M_POLICY;

// Other supported exchanges remain on their existing USDT-M contract.  This
// fallback is deliberately explicit so adding BTC collateral for Bitget never
// changes Binance/OKX behaviour or their credential flow.
const USDT_MARGIN_POLICY = Object.freeze({
  exchange: "usdt-m",
  accountMode: null,
  productType: "USDT-FUTURES",
  settlementCoin: "USDT",
  collateralCoin: "USDT",
  collateralType: "single_asset",
  marginModel: "linear",
  requiredAccountLevel: null,
  requiredAssetMode: null,
  requiredCollateralCoins: Object.freeze(["USDT"]),
  marginMode: "crossed",
  logicalSymbol: null,
  exchangeSymbol: null,
  ccxtSymbol: null,
  baseCoin: null,
  quoteCoin: "USDT",
  marginUnit: "USDT",
  quantityUnit: "base",
  pnlCurrency: "USDT",
  supportsPresetTPSL: true,
});

function getMarginPolicy(exchangeType = "bitget") {
  return String(exchangeType || "bitget").toLowerCase() === "bitget"
    ? BITGET_COIN_M_POLICY
    : USDT_MARGIN_POLICY;
}

function isCoinMPolicy(policy) {
  return policy?.marginModel === "coin_m" || policy?.productType === "COIN-FUTURES";
}

function isBtcCollateralPolicy(policy) {
  return policy?.exchange === "bitget" && policy?.collateralCoin === "BTC";
}

module.exports = {
  BITGET_COIN_M_POLICY,
  BITGET_BTC_COLLATERAL_POLICY,
  USDT_MARGIN_POLICY,
  getMarginPolicy,
  isCoinMPolicy,
  isBtcCollateralPolicy,
};
