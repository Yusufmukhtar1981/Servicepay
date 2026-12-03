"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
if (["MONGODB_URI","MONGO_URI","MONGO_URL","DATABASE_URL"].some(k=>process.env[k]))
  throw Error("Review tests require a disposable database without ambient credentials.");
const mongoose = require("mongoose"), express = require("express"), jwt = require("jsonwebtoken");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const manifest = require("../config/dataAccountingReviewEvidence.json");
// Replace reference digests in this isolated test process only, before the
// service imports the manifest. Never use real production references in tests.
const crypto = require("node:crypto");
manifest.records.forEach((row,i)=>{ row[1]=crypto.createHash("sha256").update(`sandbox-provider-${i}`).digest("hex"); });
const service = require("../services/dataAccountingReview.service");
const Transaction = require("../models/transaction.model"), User = require("../models/user.model");
const Ledger = require("../models/ledgerEntry.model"), Commission = require("../models/commission.model");
const Audit = require("../models/adminAuditLog.model"), Role = require("../models/role.model");
const Rule = require("../models/productCommission.model"), { Event } = require("../models/profitSharing.models");
const router = require("../routes/dataAccountingReview.routes");
let mongo,server,base,owner,customer,agent,headOfficeWithoutGrant;
const oid=()=>new mongoose.Types.ObjectId();
function fixture(index=0) {
  const [jobId,,cost]=manifest.records[index],_id=new mongoose.Types.ObjectId(jobId),debitId=oid(),customerId=customer?._id||oid();
  const tx={_id,customerId,amount:cost,provider:"TELECOM_ABODE",serviceType:"DATA",status:"SUCCESSFUL",
    dispatchStatus:"SUCCEEDED",providerRequestId:`sandbox-provider-${index}`,reference:`sandbox-ref-${index}`,
    createdAt:new Date("2026-11-27T00:00:00Z"),updatedAt:new Date("2026-11-27T00:00:00Z"),
    debitLedgerEntryId:debitId,hierarchyCapturedAt:new Date("2026-11-27T00:00:00Z"),agentId:agent?._id||oid(),
    providerResponse:{providerPrice:cost,dataSuccessEffects:{commission:{status:"BLOCKED",
      accountingReview:{required:true},attempts:500,nextAttemptAt:null}}}};
  const ledger=[{_id:debitId,transactionId:_id,user:customerId,reference:tx.reference,direction:"DEBIT",
    status:"POSTED",amount:cost,openingBalance:cost+20.12345,closingBalance:20.12345,
    idempotencyKey:`sandbox-debit-${index}`}];
  const rule={_id:oid(),serviceType:"DATA",productCode:"DATA",updatedAt:new Date("2026-11-01T00:00:00Z")};
  return {tx,ledger,rule};
}
const auth=id=>jwt.sign({id:String(id),authTokenVersion:0},process.env.JWT_SECRET,{algorithm:"HS256",expiresIn:"1h"});
async function request(path="",who=owner,body,key="sandbox-review-00000001"){
 const response=await fetch(base+path,{method:body?"POST":"GET",headers:{
  ...(who?{Authorization:"Bearer "+auth(who._id)}:{}),...(body?{"Content-Type":"application/json","Idempotency-Key":key}:{})},
  ...(body?{body:JSON.stringify(body)}:{})});
 return {status:response.status,body:await response.json(),cache:response.headers.get("cache-control")};
}
test.before(async()=>{
 mongo=await MongoMemoryReplSet.create({replSet:{count:1},instanceOpts:[{args:["--nounixsocket"]}]});
 await mongoose.connect(mongo.getUri());
 await Promise.all([User.init(),Role.init(),Audit.init()]);
 const role=await Role.create({name:"SANDBOX_FINANCE_REVIEW",displayName:"Sandbox finance review",department:"FINANCE",
  permissions:["finance.reconcile","transactions.view"],status:"ACTIVE"});
 const make=(role,suffix,phone,staffRoleId)=>User.create({fullName:`Sandbox ${suffix}`,email:`${suffix}@example.invalid`,
  phone,password:"SandboxOnly123!",role,status:"ACTIVE",walletBalance:1234.12345,commissionBalance:20,staffRoleId});
 owner=await make("HEAD_OFFICE","owner","08060002001",role._id);
 headOfficeWithoutGrant=await make("HEAD_OFFICE","unassigned","08060002002");
 customer=await make("CUSTOMER","customer","08060002003");
 agent=await make("AGENT","agent","08060002004");
 const rows=manifest.records.map((_,i)=>fixture(i));
 await Transaction.collection.insertMany(rows.map(r=>r.tx));await Ledger.collection.insertMany(rows.flatMap(r=>r.ledger));
 await Rule.collection.insertOne({...rows[0].rule,isActive:true});
 const app=express();app.use(express.json());app.use("/review",router);
 await new Promise(resolve=>{server=app.listen(0,"127.0.0.1",resolve);});base=`http://127.0.0.1:${server.address().port}/review`;
});
test.after(async()=>{if(server)await new Promise(r=>server.close(r));await mongoose.disconnect();await mongo?.stop();});
test("all 31 list entries preserve unknown supplier costs and never certify the lookup amount",async()=>{
 const result=await request();assert.equal(result.status,200);assert.equal(result.body.jobs.length,31);
 assert.equal(result.body.financialExecutionEnabled,false);assert.equal(result.body.canReview,true);
 assert.equal(result.body.totals.fullyReconciled,0);assert.equal(result.body.totals.verifiedSupplierCosts,null);
 assert.ok(result.body.jobs.every(j=>j.verifiedSupplierCost===null&&j.eligibleCommission===null&&!j.approvalEligible));
 assert.match(result.cache,/no-store/);
});
test("actual router denies unauthenticated, customer, agent and unassigned financial writes",async()=>{
 assert.equal((await request("",null)).status,401);
 assert.equal((await request("",customer)).status,403);
 assert.equal((await request("",agent)).status,403);
 const view=await request("",headOfficeWithoutGrant);assert.equal(view.status,200);assert.equal(view.body.canReview,false);
 assert.equal((await request(`/${manifest.records[0][0]}/decisions`,headOfficeWithoutGrant,{})).status,403);
});
test("unverified approval and forged supplier amounts are rejected without audit or financial writes",async()=>{
 const job=(await service.load())[0],before=await Audit.countDocuments({});
 let result=await request(`/${job.jobId}/decisions`,owner,{decision:"APPROVE_VERIFIED_CORRECTION",
  note:"Independently verified evidence is not available.",evidenceDigest:job.evidenceDigest});
 assert.equal(result.status,409);assert.equal(result.body.code,"ENTITLEMENT_UNVERIFIED");
 result=await request(`/${job.jobId}/decisions`,owner,{decision:"HOLD_SUPPLIER_EVIDENCE",
  note:"Keep the original accounting hold in place.",evidenceDigest:job.evidenceDigest,supplierCost:0});
 assert.equal(result.status,400);assert.equal(await Audit.countDocuments({}),before);
});
test("audited hold is idempotent under concurrent submissions; source, balances and ledgers never change",async()=>{
 const job=(await service.load())[0],txBefore=await Transaction.findById(job.jobId).lean(),
  ledgerBefore=await Ledger.find({transactionId:job.jobId}).lean(),userBefore=await User.findById(customer._id).lean();
 const body={decision:"HOLD_SUPPLIER_EVIDENCE",note:"Await authoritative supplier settlement evidence.",evidenceDigest:job.evidenceDigest};
 const responses=await Promise.all(Array.from({length:4},()=>request(`/${job.jobId}/decisions`,owner,body)));
 assert.ok(responses.every(r=>r.status===200&&r.body.financialWrites===0&&r.body.executed===false));
 assert.equal(new Set(responses.map(r=>r.body.review.id)).size,1);
 const history=await service.history(job.jobId);assert.equal(history.reviews.length,1);
 assert.equal(history.reviews[0].decision,body.decision);assert.equal(history.reviews[0].execution,"NOT_EXECUTED");
 assert.deepEqual(await Transaction.findById(job.jobId).lean(),txBefore);
 assert.deepEqual(await Ledger.find({transactionId:job.jobId}).lean(),ledgerBefore);
 assert.deepEqual(await User.findById(customer._id).lean(),userBefore);
 assert.equal(await Commission.countDocuments({}),0);
 const conflict=await request(`/${job.jobId}/decisions`,owner,{...body,note:"A different review must not reuse this key."});
 assert.equal(conflict.status,409);assert.equal(conflict.body.code,"IDEMPOTENCY_CONFLICT");
});
test("stale evidence, out-of-cohort IDs and secret-bearing review notes fail closed",async()=>{
 const job=(await service.load())[0];
 assert.equal((await request(`/${oid()}`)).status,404);
 const body={decision:"ESCALATE_FINANCE",note:"Management review required before any adjustment.",evidenceDigest:"a".repeat(64)};
 assert.equal((await request(`/${job.jobId}/decisions`,owner,body,"sandbox-stale-key-001")).body.code,"STALE_EVIDENCE");
 assert.equal((await request(`/${job.jobId}/decisions`,owner,{...body,note:"token=should-not-be-persisted"},"sandbox-secret-key-01")).status,400);
});
test("ledger amount mismatch and conflicting records are distinct from catalogue losses",()=>{
 const f=fixture();let d=service.describe(f.tx,f);
 assert.equal(d.classification,"SUPPLIER_EVIDENCE_MISSING");assert.equal(d.integrity.ledgerBalanced,true);
 assert.equal(d.ledger[0].openingBalance,f.ledger[0].openingBalance,"Legacy fractions must not be normalized.");
 f.ledger[0].amount-=1;assert.equal(service.describe(f.tx,f).classification,"AMOUNT_MISMATCH");
 f.ledger.push({...f.ledger[0],_id:oid(),direction:"CREDIT"});
 assert.equal(service.describe(f.tx,f).classification,"DUPLICATE_OR_CONFLICTING");
});
test("only authenticated persisted debit evidence is recognized; forged or misreferenced receipts fail",()=>{
 const {tx}=fixture(),canonical={provider:"TELECOM_ABODE",serviceType:"DATA",requestReference:tx.providerRequestId,
  supplierDebitKobo:300000,reportedAmountKobo:300000,source:"AUTHENTICATED_PURCHASE_BALANCE_DELTA",
  otherDirectCostsKobo:null,expensesVerified:false};
 const event={_id:`provider-debit:${tx._id}`,kind:"PROVIDER_DEBIT_EVIDENCE",transaction:tx._id,
  data:{...canonical,fingerprint:service.digest(canonical)}};
 assert.equal(service.supplierReceipt(tx,[event]).supplierDebitKobo,300000);
 event.data.supplierDebitKobo=1;assert.equal(service.supplierReceipt(tx,[event]),null);
 event.data.supplierDebitKobo=300000;event.transaction=oid();assert.equal(service.supplierReceipt(tx,[event]),null);
});
test("history cursor exposes the complete audit trail without altering source records",async()=>{
 const job=(await service.load())[0],tx=await Transaction.findById(job.jobId).lean();
 await Audit.collection.insertMany(Array.from({length:55},(_,i)=>({_id:oid(),actorId:owner._id,actorRole:"HEAD_OFFICE",
  targetUserId:tx.customerId,action:"FINTECH_OPERATION",reason:"Sandbox history pagination evidence.",
  metadata:{operation:"DATA_ACCOUNTING_REVIEW",transactionId:tx._id,decision:"ESCALATE_FINANCE",evidenceDigest:job.evidenceDigest},
  createdAt:new Date(Date.now()+i*1000)})));
 const first=await service.history(job.jobId);assert.equal(first.reviews.length,50);assert.ok(first.nextReviewCursor);
 const second=await service.history(job.jobId,first.nextReviewCursor);assert.equal(second.reviews.length,6);
 assert.equal(new Set([...first.reviews,...second.reviews].map(r=>r.id)).size,56);
});
test("verified individual no-award approval is an audit decision only, never job execution or reconciliation",async()=>{
 const tx=await Transaction.findById(manifest.records[30][0]).lean();
 const canonical={provider:"TELECOM_ABODE",serviceType:"DATA",requestReference:tx.providerRequestId,
  supplierDebitKobo:tx.amount*100,reportedAmountKobo:tx.amount*100,source:"AUTHENTICATED_PURCHASE_BALANCE_DELTA",
  otherDirectCostsKobo:null,expensesVerified:false};
 await Event.collection.insertOne({_id:`provider-debit:${tx._id}`,kind:"PROVIDER_DEBIT_EVIDENCE",transaction:tx._id,
  data:{...canonical,fingerprint:service.digest(canonical)}});
 const jobs=await service.load(),job=jobs.find(j=>j.jobId===String(tx._id));
 assert.equal(job.approvalEligible,true);assert.equal(job.eligibleCommission,null);
 assert.equal(job.correctionProposal.plannedCommissionKobo,0);
 const beforeUser=await User.findById(customer._id).lean(),beforeLedger=await Ledger.find({transactionId:tx._id}).lean();
 const result=await request(`/${tx._id}/decisions`,owner,{decision:"APPROVE_VERIFIED_CORRECTION",
  note:"Approve only the evidenced no-award proposal; execute no changes.",evidenceDigest:job.evidenceDigest},"sandbox-approve-key-001");
 assert.equal(result.status,200);assert.equal(result.body.executed,false);assert.equal(result.body.financialWrites,0);
 assert.equal(result.body.review.proposal.kind,"VERIFIED_NONPOSITIVE_PROFIT_NO_AWARD");
 assert.equal(result.body.review.execution,"NOT_EXECUTED");
 assert.deepEqual(await Transaction.findById(tx._id).lean(),tx);
 assert.deepEqual(await User.findById(customer._id).lean(),beforeUser);
 assert.deepEqual(await Ledger.find({transactionId:tx._id}).lean(),beforeLedger);
 assert.equal(await Commission.countDocuments({}),0);
});
