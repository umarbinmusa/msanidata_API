const { purchase } = require("../supplierClient");

// Airtime network IDs used by the website and the /api/v2 layer.
// NOTE: 9MOBILE is 4 for airtime but 6 for data — see Data/Data.js.
const AIRTIME_NETWORKS = { 1: "MTN", 2: "GLO", 3: "AIRTEL", 4: "9MOBILE" };

const buyAirtime = async ({ network, mobile_number, amount }) => {
  const networkName = Object.prototype.hasOwnProperty.call(AIRTIME_NETWORKS, network)
    ? AIRTIME_NETWORKS[network]
    : null;
  if (!networkName) return { status: false, msg: "Invalid network" };

  const result = await purchase("/airtime", {
    phone: String(mobile_number),
    network: networkName,
    amount: Number(amount),
  });
  if (!result.ok) return { status: false, msg: result.message };

  return {
    status: true,
    msg: result.pending
      ? `${networkName} airtime purchase is being processed`
      : `${networkName} airtime purchase successful`,
    apiResponseId: result.transactionId,
    pending: result.pending,
  };
};
module.exports = buyAirtime;
