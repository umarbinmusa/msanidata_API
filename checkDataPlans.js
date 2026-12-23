// Read-only check: compares msani's data plans with what SPP actually sells.
// Changes nothing and buys nothing. Run:  node checkDataPlans.js
require("dotenv").config();
const axios = require("axios");
const mongoose = require("mongoose");
const Data = require("./Models/dataModel");

const clean = (v) => String(v || "").toUpperCase().replace(/\s+/g, "");

(async () => {
  const api = axios.create({
    baseURL: process.env.ASSALAM_API_URL,
    headers: { Authorization: `Bearer ${process.env.ASSALAM_API_KEY}` },
    timeout: 90000,
  });

  for (const path of ["/wallet", "/services", "/data/plans"]) {
    try {
      const { data } = await api.get(path);
      if (path !== "/data/plans") {
        console.log(`SPP ${path}:`, JSON.stringify(data));
        continue;
      }
      await mongoose.connect(process.env.MONGODB_URI);
      const spp = new Map(data.plans.map((p) => [String(p.planCode), p]));
      const mine = await Data.find({ isAvailable: true });
      const problems = [];
      for (const m of mine) {
        const s = spp.get(String(m.id));
        const label = `id ${m.id} ${m.plan_network} ${m.plan}`;
        if (!s) problems.push(`${label}: SPP has no available plan with this code`);
        else if (clean(s.network) !== clean(m.plan_network) || clean(s.name) !== clean(m.plan))
          problems.push(`${label}: on SPP this code is ${s.network} ${s.name}`);
        else if (Number(s.price) > Number(m.my_price))
          problems.push(`${label}: SPP charges ${s.price}, you sell at ${m.my_price}`);
      }
      const broken = data.plans.filter((p) => String(p.planCode).startsWith("[object"));
      console.log(`\nmsani plans: ${mine.length}, SPP plans: ${spp.size}, problems: ${problems.length}`);
      problems.forEach((p) => console.log(" - " + p));
      if (broken.length)
        console.log(`SPP has ${broken.length} plan(s) with a broken code: run fixExistingPlans.js on SPP`);
      const costs = await mongoose.connection.collection("costprices").distinct("network");
      console.log("msani cost price rows:", costs.join(", ") || "NONE");
    } catch (error) {
      const r = error.response;
      console.log(`${path} failed:`, r ? `${r.status} ${JSON.stringify(r.data)}` : error.message);
    }
  }
  await mongoose.disconnect();
})();
