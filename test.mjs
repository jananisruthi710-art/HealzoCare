import {test} from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import http from 'node:http';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'carebot-'));process.env.DB_FILE=path.join(dir,'test.sqlite');
const {handler,db,extractPdf,parseLines,pdfAssetDir}=await import('./server.mjs');
test('PDF extraction, menu catalogue, explicit assignment, duplicates and persistent records',async t=>{
 const server=http.createServer(handler);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{await new Promise(r=>server.close(r));db.close();fs.rmSync(dir,{recursive:true,force:true})});const base='http://127.0.0.1:'+server.address().port;
 const html=await fetch(base);const cookie=html.headers.get('set-cookie').split(';')[0];let content=await html.text();const csrf=content.match(/const csrf="([a-f0-9]+)"/)[1];
 const headers={'Cookie':cookie,'X-CareBot-Session':csrf,'Content-Type':'application/json'};
 async function req(url,method='GET',body){return fetch(base+url,{method,headers,...(body?{body:JSON.stringify(body)}:{})})}
 async function j(url,method='GET',body){let res=await req(url,method,body);assert.ok(res.ok,await res.clone().text());return res.json()}
 assert.equal((await fetch(base+'/api/history')).status,401);
 assert.equal(pdfAssetDir('C:\\Users\\Demo\\node_modules\\pdfjs-dist','standard_fonts'),'C:/Users/Demo/node_modules/pdfjs-dist/standard_fonts/');
 let cat=await j('/api/catalogue');assert.equal(cat.corporates.length,5);assert.ok(cat.corporates.includes('Infosys'));assert.ok(cat.corporates.includes('Zoho'));assert.ok(cat.corporates.includes('Tata 1mg'));assert.ok(cat.carePrograms.find(x=>x.id==='mental').options.some(x=>x.id==='counselling'));
 const sample=await j('/api/sample','POST',{});assert.equal(sample.employees.length,5);assert.equal(sample.rejected.length,0);assert.equal(sample.employees[0].employee_id,'ZC101');
 let payload={draftId:sample.draftId,employeeIds:sample.employees.map(x=>x.employee_id),corporate:'VigilixHub',kind:'package',serviceId:'basic'};
 assert.equal((await req('/api/assign','POST',payload)).status,400);assert.equal((await j('/api/history')).assignments.length,0);
 let result=await j('/api/assign','POST',{...payload,confirmed:true});assert.equal(result.assigned,5);
 let second=await j('/api/upload','POST',{base64:fs.readFileSync('samples/sample_employee_list.pdf').toString('base64')});assert.equal(second.employees.length,5);
 result=await j('/api/assign','POST',{...payload,draftId:second.draftId,confirmed:true});assert.equal(result.assigned,0);assert.equal(result.duplicates.length,5);
 const third=await j('/api/sample','POST',{});result=await j('/api/assign','POST',{...payload,draftId:third.draftId,kind:'program',serviceId:'counselling',employeeIds:['ZC101'],confirmed:true});assert.equal(result.assigned,1);assert.equal((await j('/api/history')).assignments.length,6);
 assert.equal((await j('/api/help','POST',{message:'show health packages'})).topic,'packages');assert.equal((await j('/api/help','POST',{message:'mental wellness'})).topic,'programs');
 assert.equal(parseLines(['Employee ID | Name','ZC001 | Asha Demo','ZC001 | Wrong Demo','ZC002 | Meera Demo']).employees.length,1);
 assert.equal(db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n,6);
 console.log('Passed: real PDF upload & extraction, catalogue, selection validation, confirmed package/care programme assignment, persistent history, duplicate prevention.');
});
