// ─────────────────────────────────────────────────────────────────────────────
// marginPolicy.js — the account-collateral contract used by every live tier.
//
// Bitget's BTCUSDT contract is a USDT-M linear perpetual.  BTC therefore cannot
// be passed as `marginCoin` to the order endpoints: the contract still settles
// in USDT.  BTC is enabled as collateral at the UTA account level instead.
// Keeping this distinction in one module prevents a tier/strategy from
// accidentally changing the exchange contract or settlement asset.
// ─────────────────────────────────────────────────────────────────────────────

const BITGET_BTC_COLLATERAL_POLICY = Object.freeze({
  exchange: "bitget",
  productType: "USDT-FUTURES",
  settlementCoin: "USDT",
  collateralCoin: "BTC",
  collateralType: "multi_asset",
  requiredAccountLevel: "advanced",
  requiredAssetMode: "multi_assets",
  requiredCollateralCoins: Object.freeze(["BTC", "USDT"]),
  marginMode: "crossed",
});

// Other supported exchanges remain on their existing USDT-M contract.  This
// fallback is deliberately explicit so adding BTC collateral for Bitget never
// changes Binance/OKX behaviour or their credential flow.
const USDT_MARGIN_POLICY = Object.freeze({
  exchange: "usdt-m",
  productType: "USDT-FUTURES",
  settlementCoin: "USDT",
  collateralCoin: "USDT",
  collateralType: "single_asset",
  requiredAccountLevel: null,
  requiredAssetMode: null,
  requiredCollateralCoins: Object.freeze(["USDT"]),
  marginMode: "crossed",
});

function getMarginPolicy(exchangeType = "bitget") {
  return String(exchangeType || "bitget").toLowerCase() === "bitget"
    ? BITGET_BTC_COLLATERAL_POLICY
    : USDT_MARGIN_POLICY;
}

function isBtcCollateralPolicy(policy) {
  return policy?.exchange === "bitget" && policy?.collateralCoin === "BTC";
}

module.exports = {
  BITGET_BTC_COLLATERAL_POLICY,
  USDT_MARGIN_POLICY,
  getMarginPolicy,
  isBtcCollateralPolicy,
};
