"use strict";
const service = require("../services/dataAccountingReview.service");
const canReview = req => (req.staffRole?.permissions || []).some(p =>
  String(p).trim().toLowerCase() === "finance.reconcile");
const handle = action => async (req,res) => {
  res.set("Cache-Control","private, no-store");
  try { await action(req,res); } catch(e) {
    const known = Number.isInteger(e.status) && e.status >= 400 && e.status < 500;
    res.status(known ? e.status : 503).json({ success:false,code:known ? e.code : "ACCOUNTING_REVIEW_UNAVAILABLE",
      message:known ? e.message : "The complete evidence could not be read or the audit decision could not be saved. No financial correction was executed." });
  }
};
exports.list = handle(async(req,res) => {
  const jobs = await service.load();
  res.json({success:true,asOf:new Date(),cohortSize:31,canReview:canReview(req),financialExecutionEnabled:false,
    totals:service.totals(jobs),jobs});
});
exports.detail = handle(async(req,res) => {
  const job = (await service.load()).find(j=>j.jobId===req.params.id);
  if (!job) return res.status(404).json({success:false,message:"Job not found in the approved cohort."});
  res.json({success:true,job,...await service.history(job.jobId),canReview:canReview(req)});
});
exports.history = handle(async(req,res) => res.json({success:true,...await service.history(req.params.id,req.query.cursor)}));
exports.decide = handle(async(req,res) => {
  if (!canReview(req)) return res.status(403).json({success:false,message:"Explicit finance.reconcile permission is required."});
  const review=await service.decide({jobId:req.params.id,actor:req.user,body:req.body,key:req.get("Idempotency-Key")});
  res.json({success:true,review,financialWrites:0,executed:false});
});
