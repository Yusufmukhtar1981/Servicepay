const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const { DeliveryOffice, DeliveryAuditLog } = require("../models/deliveryCenter.models");
const officeSvc = require("../services/deliveryCenter.offices");

test("createOffice accepts empty GPS, validates invalid GPS, prevents duplicates, and auto-generates unique officeCode", async (t) => {
  const offices = [];
  const audits = [];

  const origFindOne = DeliveryOffice.findOne;
  const origExists = DeliveryOffice.exists;
  const origCreate = DeliveryOffice.create;
  const origFindById = DeliveryOffice.findById;
  const origAuditCreate = DeliveryAuditLog.create;

  t.after(() => {
    DeliveryOffice.findOne = origFindOne;
    DeliveryOffice.exists = origExists;
    DeliveryOffice.create = origCreate;
    DeliveryOffice.findById = origFindById;
    DeliveryAuditLog.create = origAuditCreate;
  });

  const makeQ = (val) => ({
    populate() { return this; },
    async lean() { return val; },
    then(r, j) { return Promise.resolve(val).then(r, j); },
  });

  DeliveryOffice.findOne = (q) => {
    const found = offices.find((o) => {
      if (q.officeCode) return o.officeCode === q.officeCode;
      if (q.state && q.lga && q.name) {
        return o.state === q.state && q.lga.test(o.lga) && q.name.test(o.name);
      }
      return false;
    });
    return makeQ(found || null);
  };
  DeliveryOffice.exists = async (q) => offices.find((o) => o.officeCode === q.officeCode) || null;
  DeliveryOffice.create = async (doc) => {
    const saved = { _id: new mongoose.Types.ObjectId(), ...doc };
    offices.push(saved);
    return saved;
  };
  DeliveryOffice.findById = (id) => makeQ(offices.find((o) => String(o._id) === String(id)) || null);
  DeliveryAuditLog.create = async (entry) => {
    audits.push(entry);
    return entry;
  };

  const hoReq = (body) => ({
    user: { _id: new mongoose.Types.ObjectId(), role: "HEAD_OFFICE" },
    staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE" },
    body,
  });

  // 1. Create without GPS coordinates (completely optional)
  const created = await officeSvc.createOffice(
    hoReq({
      name: "Kano Central Delivery Office",
      address: "15 Zoo Road",
      state: "Kano",
      lga: "Tarauni",
      contactPhone: "08030001234",
      landmark: "Opposite Zoo Gate",
    })
  );
  assert.match(created.officeCode, /^SPOFF-KAN-/);
  assert.equal(created.geoLocation.latitude, null);
  assert.equal(created.geoLocation.longitude, null);
  assert.equal(created.geoLocation.landmark, "Opposite Zoo Gate");
  assert.ok(audits.some((a) => a.action === "DELIVERY_OFFICE_CREATED"));

  // 2. Prevent duplicate office in same State & LGA
  await assert.rejects(
    () =>
      officeSvc.createOffice(
        hoReq({
          name: "kano central delivery office",
          address: "15 Zoo Road",
          state: "Kano",
          lga: "Tarauni",
          contactPhone: "08030001234",
        })
      ),
    (err) => err.status === 409 && /already exists/i.test(err.message)
  );

  // 3. Reject invalid latitude / partial coordinates
  await assert.rejects(
    () =>
      officeSvc.createOffice(
        hoReq({
          name: "Abuja Hub",
          address: "Wuse 2",
          state: "FCT",
          lga: "Municipal Area Council",
          contactPhone: "08030005555",
          latitude: 120,
          longitude: 7.49,
        })
      ),
    (err) => err.status === 400 && /Latitude must be a valid number between -90 and 90/i.test(err.message)
  );

  await assert.rejects(
    () =>
      officeSvc.createOffice(
        hoReq({
          name: "Abuja Hub",
          address: "Wuse 2",
          state: "FCT",
          lga: "Municipal Area Council",
          contactPhone: "08030005555",
          latitude: 9.07,
        })
      ),
    (err) => err.status === 400 && /both latitude and longitude/i.test(err.message)
  );
});
