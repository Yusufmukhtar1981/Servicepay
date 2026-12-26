const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const express = require("express");
const jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const User = require("../models/user.model");
const Role = require("../models/role.model");
const Campaign = require("../models/pushCampaign.model");
const Recipient = require("../models/pushRecipient.model");
const Notification = require("../models/notification.model");
const Audit = require("../models/adminAuditLog.model");
const Device = require("../models/customerPushDevice.model");
const Source = require("../models/customerPushSourceState.model");
const service = require("../services/pushCampaign.service");
let repl, server, base, owner, customer, other, staff, viewer, limited;
const oid = () => new mongoose.Types.ObjectId();
const bearer = id => jwt.sign({ id: String(id), authTokenVersion: 0 }, process.env.JWT_SECRET, { expiresIn: "5m" });
async function request(path, id, body, method = body ? "POST" : "GET") {
  const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json",
    ...(id ? { Authorization: `Bearer ${bearer(id)}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
}
const content = (changes = {}) => ({ title: "Internal test", message: "Open ServicePay for an update.",
  audience: { kind: "ALL_CUSTOMERS" }, confirmation: true, idempotencyKey: "isolated-request-key-123", ...changes });
test.before(async () => {
  assert(!process.env.MONGODB_URI && !process.env.FIREBASE_SERVICE_ACCOUNT_JSON &&
    !process.env.FIREBASE_SERVICE_ACCOUNT_JSON_REPLACEMENT, "Production secrets must be stripped");
  process.env.JWT_SECRET = "isolated-local-push-campaign-tests";
  repl = await MongoMemoryReplSet.create({ replSet: { count: 1 }, instanceOpts: [{ args: ["--nounixsocket"] }] });
  await mongoose.connect(repl.getUri(), { autoIndex: false });
  for (const model of [User, Role, Campaign, Recipient, Notification, Audit, Device, Source]) await model.createCollection();
  await Promise.all([Campaign.createIndexes(), Recipient.createIndexes(), Notification.createIndexes(), Device.createIndexes()]);
  const app = express(); app.use(express.json());
  app.use("/api/admin/push-notifications", require("../routes/adminPush.routes"));
  server = await new Promise(resolve => { const s = app.listen(0,"127.0.0.1",()=>resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/admin/push-notifications`;
});
test.beforeEach(async () => {
  delete process.env.CUSTOMER_PUSH_DELIVERY_ENABLED;
  await Promise.all([User, Role, Campaign, Recipient, Notification].map(model => model.deleteMany({})));
  // Disposable local replica only; production audit immutability remains intact.
  await Audit.collection.deleteMany({});
  owner=oid();customer=oid();other=oid();staff=oid();viewer=oid();limited=oid();
  const sendRole=oid(), viewRole=oid(), limitedRole=oid();
  await Role.collection.insertMany([
    {_id:sendRole,name:"PUSH_OPERATOR",status:"ACTIVE",department:"ADMINISTRATION",scopeType:"GLOBAL",
      permissions:["notifications.view","notifications.send"]},
    {_id:viewRole,name:"PUSH_READER",status:"ACTIVE",department:"ADMINISTRATION",scopeType:"GLOBAL",
      permissions:["notifications.view"]},
    {_id:limitedRole,name:"PUSH_BRANCH",status:"ACTIVE",department:"ADMINISTRATION",scopeType:"BRANCH",
      permissions:["notifications.view","notifications.send"]},
  ]);
  await User.collection.insertMany([
    {_id:owner,fullName:"Owner",role:"HEAD_OFFICE",status:"ACTIVE",authTokenVersion:0},
    {_id:customer,fullName:"Customer One",email:"one@example.test",role:"CUSTOMER",status:"ACTIVE",authTokenVersion:0},
    {_id:other,fullName:"Customer Two",role:"CUSTOMER",status:"SUSPENDED",authTokenVersion:0},
    {_id:staff,fullName:"Operator",role:"STAFF",isStaff:true,staffRoleId:sendRole,status:"ACTIVE",authTokenVersion:0},
    {_id:viewer,fullName:"Reader",role:"STAFF",isStaff:true,staffRoleId:viewRole,status:"ACTIVE",authTokenVersion:0},
    {_id:limited,fullName:"Branch",role:"STAFF",isStaff:true,staffRoleId:limitedRole,status:"ACTIVE",authTokenVersion:0},
  ]);
});
test.after(async () => {
  if(server)await new Promise(resolve=>server.close(resolve));
  await mongoose.disconnect(); if(repl)await repl.stop();
});
test("authentication and global staff authorization protect every surface", async () => {
  for (const path of ["/capabilities","/customers","/campaigns"]) {
    assert.equal((await request(path,null)).status,401);
    assert.equal((await request(path,customer)).status,403);
    assert.equal((await request(path,limited)).status,403);
  }
  assert.equal((await request("/campaigns",viewer)).status,200);
  assert.equal((await request("/customers",viewer)).status,403);
  assert.equal((await request("/campaigns",viewer,content())).status,403);
  // Only Head Office may send, even for staff granted the send permission.
  assert.equal((await request("/capabilities",staff)).body.canSend,false);
  assert.equal((await request("/capabilities",owner)).body.canSend,true);
});
test("live delivery defaults off and rejects queuing without writes", async () => {
  const capabilities=await request("/capabilities",owner);
  assert.equal(capabilities.body.deliveryEnabled,false);
  assert.equal((await request("/campaigns",owner,content())).status,503);
  assert.equal(await Campaign.countDocuments(),0);
  assert.equal(await Notification.countDocuments(),0);
  assert.equal(await service.processBatch(),0);
});
test("customer search returns only customers and no device/session secrets", async () => {
  const result=await request("/customers?search=One",staff);
  assert.equal(result.body.total,1); assert.equal(result.body.customers[0].id,String(customer));
  assert(!JSON.stringify(result.body).includes("authTokenVersion"));
});
test("audience previews support all, active, individual and selected customers", async () => {
  for(const [audience,count] of [[{kind:"ALL_CUSTOMERS"},2],[{kind:"ACTIVE_CUSTOMERS"},1],
    [{kind:"SELECTED_CUSTOMERS",userIds:[String(customer)]},1],
    [{kind:"SELECTED_CUSTOMERS",userIds:[String(customer),String(other),String(customer)]},2]]) {
    const r=await request("/preview",owner,{audience});assert.equal(r.status,200);assert.equal(r.body.count,count);
  }
});
test("invalid or non-customer recipient IDs and role injection fail closed", async () => {
  for(const audience of [{kind:"ROLE",role:"HEAD_OFFICE"},{kind:"SELECTED_CUSTOMERS",userIds:[]},
    {kind:"SELECTED_CUSTOMERS",userIds:[String(owner)]},{kind:"SELECTED_CUSTOMERS",userIds:[{$ne:null}]}]) {
    assert.equal((await request("/preview",owner,{audience})).status,400);
  }
});
test("queue creation requires explicit confirmation and bounded content", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  for(const body of [content({confirmation:false}),content({title:""}),content({message:"x".repeat(2001)}),
    content({idempotencyKey:"short"})]) assert.equal((await request("/campaigns",owner,body)).status,400);
  assert.equal(await Campaign.countDocuments(),0);
});
test("all-customer campaign snapshots customer-only recipients and audit atomically", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  const r=await request("/campaigns",owner,content()); assert.equal(r.status,202);
  assert.equal(r.body.campaign.recipientCount,2);
  assert.equal(await Recipient.countDocuments(),2);
  assert.equal(await Recipient.countDocuments({userId:owner}),0);
  assert.equal(await Audit.countDocuments({action:"PUSH_CAMPAIGN_QUEUED"}),1);
  assert.equal(await Notification.countDocuments(),0);
});
test("simultaneous repeated submission creates one campaign and one recipient snapshot", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  const replies=await Promise.all(Array.from({length:4},()=>request("/campaigns",owner,content())));
  assert(replies.every(r=>r.status===202));assert.equal(await Campaign.countDocuments(),1);
  assert.equal(await Recipient.countDocuments(),2);assert.equal(await Audit.countDocuments(),1);
});
test("request key cannot be reused for changed content", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  await request("/campaigns",owner,content());
  assert.equal((await request("/campaigns",owner,content({title:"Different"}))).status,409);
});
test("ambiguous submission can be resolved with same key while delivery gate is off", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  const initial=await request("/campaigns",owner,content());
  delete process.env.CUSTOMER_PUSH_DELIVERY_ENABLED;
  const retry=await request("/campaigns",owner,content());
  assert.equal(retry.status,202);assert.equal(retry.body.duplicate,true);
  assert.equal(retry.body.campaign.id,initial.body.campaign.id);
});
test("concurrent workers queue once and do not send or modify customer records", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  const before=await User.find({}).lean();
  await request("/campaigns",owner,content());
  await Promise.all([service.processBatch(),service.processBatch()]);
  assert.equal(await Notification.countDocuments(),1);
  assert.equal(await Recipient.countDocuments({state:"QUEUED"}),1);
  assert.equal(await Recipient.countDocuments({state:"SKIPPED"}),1);
  assert.equal((await Campaign.findOne()).status,"COMPLETED");
  assert.deepEqual(await User.find({}).lean(),before);
});
test("recipient receipt prevents resend after notification deletion and worker restart", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  await request("/campaigns",owner,content());await service.processBatch();
  await Notification.deleteMany({});
  await service.processBatch();assert.equal(await Notification.countDocuments(),0);
});
test("turning delivery off pauses queued work without consuming recipients", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  await request("/campaigns",owner,content());
  delete process.env.CUSTOMER_PUSH_DELIVERY_ENABLED;
  assert.equal(await service.processBatch(),0);
  assert.equal(await Recipient.countDocuments({state:"PENDING"}),2);
  assert.equal(await Notification.countDocuments(),0);
});
test("disabled release does not add Customer push state to existing in-app events", async () => {
  delete process.env.CUSTOMER_PUSH_DELIVERY_ENABLED;
  const notification=await Notification.create({userId:customer,title:"Existing notification",message:"Unchanged content",type:"GENERAL"});
  const saved=await Notification.findById(notification._id).select("+customerPush").lean();
  assert.equal(saved.customerPush,undefined);
});
test("missing required uniqueness index blocks sending instead of silently weakening deduplication", async () => {
  const {verifyPushStorage}=require("../services/pushStorage.service");
  const index=(await Recipient.collection.indexes()).find(row=>row.key.campaignId===1&&row.key.userId===1);
  await Recipient.collection.dropIndex(index.name);
  try { await assert.rejects(verifyPushStorage({force:true}),/indexes are not verified/); }
  finally { await Recipient.createIndexes(); await verifyPushStorage({force:true}); }
});
test("history and detail report queue/acceptance states, never device delivery", async () => {
  process.env.CUSTOMER_PUSH_DELIVERY_ENABLED="true";
  const r=await request("/campaigns",staff,content({audience:{kind:"SELECTED_CUSTOMERS",userIds:[String(customer)]}}));
  await service.processBatch();
  await Notification.updateOne({},{$set:{"customerPush.state":"ACCEPTED","customerPush.outcome":"FCM_ACCEPTED_NOT_DELIVERED"}});
  const list=await request("/campaigns?search=Internal&page=1&limit=1",viewer);
  assert.equal(list.body.total,1);assert.equal(list.body.campaigns[0].senderName,"Operator");
  const detail=await request("/campaigns/"+r.body.campaign.id,viewer);
  assert.equal(detail.status,200);assert.deepEqual(detail.body.statistics.provider,[{state:"ACCEPTED",count:1}]);
  assert(!JSON.stringify(detail.body).includes("tokenCiphertext"));
  assert(!JSON.stringify(detail.body).includes("idempotencyKey"));
  assert.equal((await request("/campaigns/not-an-id",viewer)).status,400);
  assert.equal((await request("/campaigns/"+oid(),viewer)).status,404);
});
