const { default: axios } = require("axios");
const usersModel = require("../Models/usersModel");

const generateBillStackAcc = async ({ bankName, userId, idType, idNumber }) => {
  const { BILLSTACK_API, BILLSTACK_SECRET } = process.env;
  if (!BILLSTACK_API || !BILLSTACK_SECRET) {
    console.log(
      "BillStack config missing:",
      !BILLSTACK_API ? "BILLSTACK_API " : "",
      !BILLSTACK_SECRET ? "BILLSTACK_SECRET" : ""
    );
    return { status: false, msg: "BillStack is not configured on the server" };
  }
  try {
    const user = await usersModel.findOne({
      _id: userId,
    });

    const firstName = user.userName;
    const lastName = user.fullName ? user.fullName : user.userName;
    // BillStack needs an 11 digit Nigerian number like 08012345678
    let phone = String(user.phoneNumber || "").replace(/\D/g, "");
    if (phone.startsWith("234") && phone.length === 13) {
      phone = "0" + phone.slice(3);
    } else if (phone.length === 10) {
      phone = "0" + phone;
    }
    if (phone.length !== 11) {
      return {
        status: false,
        msg: "Your phone number must be 11 digits. Please update it in your profile and try again",
      };
    }
    const payload = {
      reference: bankName + "_" + user.email,
      email: user.email,
      phone,
      firstName,
      lastName,
      bank: bankName.toUpperCase(),
    };
    // PalmPay requires the customer's NIN or BVN
    if (bankName.toLowerCase() === "palmpay") {
      if (!idType || !idNumber) {
        if (user.nin) {
          idType = "nin";
          idNumber = user.nin;
        } else if (user.bvn) {
          idType = "bvn";
          idNumber = user.bvn;
        }
      }
      if (!idType || !idNumber) {
        return { status: false, msg: "NIN or BVN is required for PalmPay" };
      }
      payload.idType = idType;
      payload.idNumber = idNumber;
    }
    // const payload = {
    //   reference: "onisabiabdullahi@gmail.com",
    //   email: "onisabiabdullahi@gmail.com",
    //   phone: "08108126121",
    //   firstName: "onisabi",
    //   lastName: "abdullahi",
    //   bank: "PALMPAY",
    // };
    // console.log(payload);
    const billStackAcc = await axios.post(
      BILLSTACK_API + "/generateVirtualAccount/",
      payload,
      {
        headers: { Authorization: `Bearer ${BILLSTACK_SECRET}` },
      }
    );
    const accountResponse = billStackAcc.data;
    if (billStackAcc.data.status) {
      const accountDetails = accountResponse.data.account[0];
      const accountInfo = {
        bankName,
        accountNumber: accountDetails.account_number,
      };
      // console.log(accountInfo);
      await usersModel.updateOne(
        { _id: userId },
        {
          $push: { accountNumbers: accountInfo },
        }
      );
      return { status: true };
    } else {
      let errMsg =
        accountResponse.message ||
        `unable to generate ${bankName} account at the moment`;
      if (errMsg == "Refrence already exist") {
        errMsg = `You have generated ${bankName} account before `;
      }
      return {
        status: false,
        msg: errMsg,
      };
    }
  } catch (error) {
    console.log(
      "BillStack error:",
      error?.response?.status,
      error?.response?.data || error?.code || error?.message
    );
    let errMsg =
      error?.response?.data?.message ||
      (error?.response
        ? `BillStack error (${error.response.status})`
        : `Could not reach BillStack (${error?.code || error?.message})`);
    return { msg: errMsg, status: false };
  }
};
module.exports = generateBillStackAcc;
