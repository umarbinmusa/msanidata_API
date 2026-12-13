const { purchase } = require("../supplierClient");

// Data network IDs used by the website and the /api/v2 layer.
// NOTE: 9MOBILE is 6 for data but 4 for airtime — see Airtime/buyAirtime.js.
const DATA_NETWORKS = { 1: "MTN", 2: "GLO", 3: "AIRTEL", 6: "9MOBILE" };

// `plan` is our numeric plan id. It doubles as the upstream `planCode`
// (the upstream exposes each plan's dataplan_id, which equals the plan id).
const BUYDATA = async ({ network, mobile_number, plan }) => {
  const networkName = Object.prototype.hasOwnProperty.call(DATA_NETWORKS, network)
    ? DATA_NETWORKS[network]
    : null;
  if (!networkName) return { status: false, msg: "Invalid network" };

  const result = await purchase("/data", {
    phone: String(mobile_number),
    network: networkName,
    planCode: String(plan),
  });
  if (!result.ok) return { status: false, msg: result.message };

  return {
    status: true,
    msg: result.pending
      ? "Data purchase is being processed"
      : "Data Purchase successful",
    // Spread into the stored receipt so the webhook can find this
    // transaction again by the upstream transaction id.
    data: { apiResponseId: result.transactionId },
    pending: result.pending,
  };
};
module.exports = BUYDATA;
