import assert from 'node:assert/strict'
import { projectWorkspace } from '../lib/living-knowledge/workspace-projection.mjs'
const scope='00000000-0000-4000-8000-000000000001',id='00000000-0000-4000-8000-000000000002'
const report={id,sections:[{tool:'artifact',edited:true,title:'SOP',text:'Escalate to Team A\nReview every Friday'},{tool:'artifact',edited:false,title:'Private generated',text:'Escalate to private team'},{tool:'memory',edited:true,title:'Private',text:'Escalate to personal inbox'},{tool:'web_search',title:'Public',text:'Escalate to support'}]}
const run=(reports=[report],query='escalate')=>projectWorkspace({scope,actor:'-123456',now:1000,reports,query})
assert.equal(run().matches.length,2)
assert.ok(run().matches.every(m=>!m.quote.includes('private')&&!m.quote.includes('personal')))
assert.ok(run().matches.every(m=>m.artifactId===id&&m.revision.length===64))
assert.equal(run([]).matches.length,0)
assert.equal(run([report],'payroll').matches.length,0)
assert.equal(run([report],'friday').matches[0].quote,'Review every Friday')
const changed={...report,sections:[{...report.sections[0],text:'Escalate to Team B'}]}
assert.equal(run([changed]).matches[0].quote,'Escalate to Team B')
assert.notEqual(run([changed]).matches[0].revision,run().matches.find(m=>m.title==='SOP').revision)
assert.equal(run([{id,sections:[{...report.sections[0],text:'x'.repeat(17000)}]}],'x').bounded,true)
assert.throws(()=>run(Array(11).fill(report)))
console.log('workspace knowledge: 10 assertions passed')
