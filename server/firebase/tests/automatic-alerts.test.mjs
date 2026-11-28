import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchBusinessAlerts } from '../notifications.mjs';
const id='11111111-2222-4333-8444-555555555555';
const business={CRM_NOTIFICATIONS_MODE:'live',CRM_NOTIFICATION_APPROVAL:'owner-approved',CRM_EMAIL_TO:'owner@example.invalid',CRM_WHATSAPP_TO:'919340098177'};
const jobs=[
 {kind:'notification',id:'a',enquiryId:id,purpose:'new_enquiry',channel:'email',recipient:business.CRM_EMAIL_TO,status:'preview'},
 {kind:'notification',id:'b',enquiryId:id,purpose:'new_enquiry',channel:'whatsapp',recipient:business.CRM_WHATSAPP_TO,status:'preview'},
 {kind:'notification',id:'c',enquiryId:id,purpose:'acknowledgement',channel:'email',recipient:'customer@example.invalid',status:'preview'},
 {kind:'notification',id:'d',enquiryId:id,purpose:'confirmed_quote',channel:'email',recipient:business.CRM_EMAIL_TO,status:'preview',quote:{id:'quote1'}},
 {kind:'notification',id:'e',enquiryId:id,purpose:'confirmed_quote',channel:'email',recipient:business.CRM_EMAIL_TO,status:'preview',quote:{id:'quote2'}},
];
const mock=(env=business)=>({env,repository:{docs:{where:(key,op,val)=>{
 assert.equal(key,'enquiryId');assert.equal(op,'==');assert.equal(val,id);
 return {get:async()=>({docs:jobs.map(data=>({data:()=>data}))})};
}}}});
test('disabled alerts never inspect outbox or call providers',async()=>{
 const runtime={env:{...business,CRM_NOTIFICATIONS_MODE:'disabled'},repository:{docs:{where:()=>{throw Error('unexpected read')}}}};
 assert.deepEqual(await dispatchBusinessAlerts(runtime,id,'new_enquiry',null,async()=>{throw Error('unexpected send')}),[]);
});
test('only business email and WhatsApp for newly persisted enquiry',async()=>{
 const calls=[];const result=await dispatchBusinessAlerts(mock(),id,'new_enquiry',null,async(_,jobId)=>{calls.push(jobId);return {status:'accepted'}});
 assert.deepEqual(calls,['a','b']);assert.deepEqual(result.map(x=>x.status),['accepted','accepted']);
});
test('a quote dispatch never sends previous quote or customer acknowledgement',async()=>{
 const calls=[];await dispatchBusinessAlerts(mock(),id,'confirmed_quote','quote2',async(_,jobId)=>{calls.push(jobId);return {status:'accepted'}});
 assert.deepEqual(calls,['e']);
});
test('provider errors do not throw away the saved enquiry',async()=>{
 const outcomes=await dispatchBusinessAlerts(mock(),id,'new_enquiry',null,async()=>{throw Error('synthetic provider rejection')});
 assert.deepEqual(outcomes.map(x=>x.status),['error','error']);
});
