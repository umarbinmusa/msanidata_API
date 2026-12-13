const { purchase } = require("../supplierClient");

const buyElectricity = async ({ meterId, meterNumber, meterType, amount }) => {
  const result = await purchase("/electricity", {
    meterId: String(meterId),
    meterNumber: String(meterNumber),
    meterType: String(meterType).toLowerCase(),
    amount: Number(amount),
  });
  if (!result.ok) return { status: false, msg: result.message };

  return {
    status: true,
    // null when the upstream response carries no token (the documented
    // /api/v2 purchase response does not include one).
    token: result.token,
    msg: result.pending
      ? "Electricity payment is being processed"
      : "Electricity token purchase successful",
    apiResponseId: result.transactionId,
    pending: result.pending,
  };
};
module.exports = buyElectricity;
