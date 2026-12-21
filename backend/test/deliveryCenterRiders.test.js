const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");

const User = require("../models/user.model");
const Delivery = require("../models/delivery.model");
const { DeliveryOffice, DeliveryAuditLog } = require("../models/deliveryCenter.models");
const riderSvc = require("../services/deliveryCenter.riders");

function oid() {
  return new mongoose.Types.ObjectId();
}

test("Delivery Manager office-based rider creation, isolation, duplicate/linking, documents, and Head Office transfer", async (t) => {
  const officeAId = oid();
  const officeBId = oid();
  const managerAId = oid();
  const managerNoOfficeId = oid();
  const headOfficeId = oid();

  const officeA = {
    _id: officeAId,
    officeCode: "SPOFF-KN-101",
    name: "Kano Central Delivery Office",
    state: "KANO",
    lga: "Nassarawa",
    address: "10 Ibrahim Taiwo Road, Kano",
    contactPhone: "08030001111",
    branchId: null,
  };
  const officeB = {
    _id: officeBId,
    officeCode: "SPOFF-KD-202",
    name: "Kaduna South Delivery Office",
    state: "KADUNA",
    lga: "Kaduna South",
    address: "5 Ahmadu Bello Way, Kaduna",
    contactPhone: "08030002222",
    branchId: null,
  };

  const storedUsers = new Map();
  const audits = [];

  function wrapUserDoc(raw) {
    const doc = {
      ...raw,
      riderProfile: raw.riderProfile
        ? {
            ...raw.riderProfile,
            toObject() {
              return { ...this };
            },
          }
        : undefined,
      async save() {
        storedUsers.set(String(this._id), { ...this });
        return this;
      },
      toObject() {
        return { ...this };
      },
    };
    return doc;
  }

  function makeQuery(result) {
    return {
      select() {
        return this;
      },
      populate() {
        return this;
      },
      sort() {
        return this;
      },
      async lean() {
        return result;
      },
      then(resolve, reject) {
        return Promise.resolve(result).then(resolve, reject);
      },
    };
  }

  const origOfficeFindById = DeliveryOffice.findById;
  const origUserExists = User.exists;
  const origUserFindOne = User.findOne;
  const origUserFindById = User.findById;
  const origUserCreate = User.create;
  const origAuditCreate = DeliveryAuditLog.create;
  const origDeliveryAgg = Delivery.aggregate;

  t.after(() => {
    DeliveryOffice.findById = origOfficeFindById;
    User.exists = origUserExists;
    User.findOne = origUserFindOne;
    User.findById = origUserFindById;
    User.create = origUserCreate;
    DeliveryAuditLog.create = origAuditCreate;
    Delivery.aggregate = origDeliveryAgg;
  });

  DeliveryOffice.findById = (id) => {
    const found =
      String(id) === String(officeAId)
        ? officeA
        : String(id) === String(officeBId)
        ? officeB
        : null;
    return makeQuery(found);
  };
  DeliveryAuditLog.create = async (entry) => {
    audits.push(entry);
    return entry;
  };
  Delivery.aggregate = async () => [];
  User.exists = async (q) => {
    for (const u of storedUsers.values()) {
      if (q.riderId && u.riderId === q.riderId) return { _id: u._id };
    }
    return null;
  };
  User.create = async (payload) => {
    const _id = oid();
    const doc = wrapUserDoc({ _id, ...payload, createdAt: new Date(), updatedAt: new Date() });
    storedUsers.set(String(_id), { ...doc });
    return doc;
  };
  User.findById = (id) => {
    const raw = storedUsers.get(String(id));
    if (!raw) return makeQuery(null);
    const office =
      String(raw.deliveryOfficeId) === String(officeAId)
        ? officeA
        : String(raw.deliveryOfficeId) === String(officeBId)
        ? officeB
        : null;
    return makeQuery({ ...raw, deliveryOfficeId: office });
  };
  User.findOne = (q) => {
    let match = null;
    for (const u of storedUsers.values()) {
      if (q._id && typeof q._id === "object" && q._id.$ne && String(u._id) === String(q._id.$ne)) continue;
      if (q._id && typeof q._id !== "object" && String(u._id) !== String(q._id)) continue;
      if (q.role && u.role !== q.role) continue;
      if (q.$or) {
        const hit = q.$or.some(
          (cond) =>
            (cond.phone && u.phone === cond.phone) ||
            (cond.email && u.email === cond.email)
        );
        if (!hit) continue;
      }
      if (q.email && u.email !== q.email) continue;
      match = wrapUserDoc(u);
      break;
    }
    return makeQuery(match);
  };

  const dmAReq = (body = {}, params = {}) => ({
    user: { _id: managerAId, role: "DELIVERY_MANAGER", deliveryOfficeId: officeAId, state: "KANO" },
    staffAccess: { isHeadOffice: false, roleName: "DELIVERY_MANAGER" },
    body,
    params,
  });

  const dmUnassignedReq = (body = {}) => ({
    user: { _id: managerNoOfficeId, role: "DELIVERY_MANAGER", deliveryOfficeId: null },
    staffAccess: { isHeadOffice: false, roleName: "DELIVERY_MANAGER" },
    body,
    params: {},
  });

  const hoReq = (body = {}, params = {}) => ({
    user: { _id: headOfficeId, role: "HEAD_OFFICE" },
    staffAccess: { isHeadOffice: true, roleName: "HEAD_OFFICE" },
    body,
    params,
  });

  // 1. Unassigned Delivery Manager is blocked with clear office-assignment message
  await assert.rejects(
    () =>
      riderSvc.createRider(
        dmUnassignedReq({
          fullName: "Musa Sani",
          phone: "08031112222",
          riderAddress: "12 Zoo Road, Kano",
          vehicleType: "MOTORCYCLE",
          plateNumber: "KN-101-AA",
          emergencyContactName: "Bala Sani",
          emergencyContactPhone: "08039990000",
          passcode: "123456",
        })
      ),
    (err) => err.status === 403 && /Head Office must assign a Delivery Office/i.test(err.message)
  );

  // 2. Delivery Manager cannot create a rider for another office
  await assert.rejects(
    () =>
      riderSvc.createRider(
        dmAReq({
          officeId: String(officeBId),
          fullName: "Musa Sani",
          phone: "08031112222",
          riderAddress: "12 Zoo Road, Kano",
          vehicleType: "MOTORCYCLE",
          plateNumber: "KN-101-AA",
          emergencyContactName: "Bala Sani",
          emergencyContactPhone: "08039990000",
          passcode: "123456",
        })
      ),
    (err) => err.status === 403 && /another delivery office/i.test(err.message)
  );

  // 3. Delivery Manager creates rider in their assigned office with masked NIN & auto SPR ID
  const created = await riderSvc.createRider(
    dmAReq({
      fullName: "Musa Sani",
      phone: "08031112222",
      email: "musa.rider@example.com",
      riderAddress: "12 Zoo Road, Kano",
      vehicleType: "MOTORCYCLE",
      plateNumber: "KN-101-AA",
      emergencyContactName: "Bala Sani",
      emergencyContactPhone: "08039990000",
      operationalLocation: "Nassarawa, Kano",
      nin: "12345678901",
      passcode: "123456",
    })
  );

  assert.match(created.riderId, /^SPR-/);
  assert.equal(String(created.deliveryOffice._id), String(officeAId));
  assert.equal(created.ninMasked, "123****8901");
  assert.equal(created.nin, undefined, "Raw NIN must never be returned");
  assert.equal(created.status, "ACTIVE");
  assert.equal(created.riderVerificationStatus, "PENDING");
  assert.ok(audits.some((a) => a.action === "RIDER_CREATED"));

  // 4. Duplicate account prevention + secure linking for existing CUSTOMER
  const existingCustId = oid();
  storedUsers.set(String(existingCustId), {
    _id: existingCustId,
    fullName: "Ibrahim Garba",
    phone: "08035556666",
    email: "ibrahim@example.com",
    role: "CUSTOMER",
    status: "ACTIVE",
  });

  await assert.rejects(
    () =>
      riderSvc.createRider(
        dmAReq({
          fullName: "Ibrahim Garba",
          phone: "08035556666",
          riderAddress: "5 Sabon Gari",
          vehicleType: "TRICYCLE",
          plateNumber: "KN-202-BB",
          emergencyContactName: "Amina Garba",
          emergencyContactPhone: "08037778888",
          passcode: "654321",
        })
      ),
    (err) => err.status === 409 && err.code === "ACCOUNT_EXISTS_LINKABLE" && err.existingAccount.canLink === true
  );

  const linked = await riderSvc.linkExistingAccountAsRider(
    dmAReq({
      phone: "08035556666",
      confirmLink: true,
      vehicleType: "TRICYCLE",
      plateNumber: "KN-202-BB",
      riderAddress: "5 Sabon Gari",
      emergencyContactName: "Amina Garba",
      emergencyContactPhone: "08037778888",
    })
  );
  assert.equal(String(linked._id), String(existingCustId));
  assert.match(linked.riderId, /^SPR-/);
  assert.equal(String(linked.deliveryOffice._id), String(officeAId));

  // Staff account cannot be linked as a rider
  const staffId = oid();
  storedUsers.set(String(staffId), {
    _id: staffId,
    fullName: "Admin Staff",
    phone: "08090000000",
    role: "HEAD_OFFICE",
    status: "ACTIVE",
  });
  await assert.rejects(
    () =>
      riderSvc.linkExistingAccountAsRider(
        dmAReq({ phone: "08090000000", confirmLink: true, vehicleType: "MOTORCYCLE", plateNumber: "KN-9" })
      ),
    (err) => err.status === 403
  );

  // 5. Manager submits documents, suspends rider, cannot reactivate unverified rider until Head Office verifies
  const docRes = await riderSvc.submitRiderDocuments(
    dmAReq({ docType: "DRIVERS_LICENSE", label: "FRSC License", reference: "FRSC-9988" }, { id: String(created._id) })
  );
  assert.ok(docRes.documents.some((d) => d.docType === "DRIVERS_LICENSE"));

  await riderSvc.updateRiderProfile(dmAReq({ status: "SUSPENDED" }, { id: String(created._id) }));
  await assert.rejects(
    () => riderSvc.updateRiderProfile(dmAReq({ status: "ACTIVE" }, { id: String(created._id) })),
    (err) => err.status === 409 && /verified riders/i.test(err.message)
  );

  // Head Office verifies rider -> Delivery Manager can now activate
  await riderSvc.updateRiderProfile(hoReq({ verificationStatus: "VERIFIED", verificationNote: "Docs OK" }, { id: String(created._id) }));
  const activated = await riderSvc.updateRiderProfile(dmAReq({ status: "ACTIVE" }, { id: String(created._id) }));
  assert.equal(activated.status, "ACTIVE");
  assert.equal(activated.riderVerificationStatus, "VERIFIED");

  // 6. Head Office transfers rider to Office B preserving history; Manager A is now blocked (403)
  const transferred = await riderSvc.transferRiderBetweenOffices(
    hoReq({ targetOfficeId: String(officeBId), reason: "Regional expansion" }, { id: String(created._id) })
  );
  assert.equal(String(transferred.deliveryOffice._id), String(officeBId));
  assert.equal(transferred.officeHistory.length, 2);

  await assert.rejects(
    () => riderSvc.updateRiderProfile(dmAReq({ status: "SUSPENDED" }, { id: String(created._id) })),
    (err) => err.status === 403 && /another delivery office/i.test(err.message)
  );
});
