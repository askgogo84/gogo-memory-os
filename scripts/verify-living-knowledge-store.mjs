import assert from 'node:assert/strict'
import {projectStoredSources,buildEvidenceGraph} from '../lib/living-knowledge/stored-projection.mjs'
const scope='00000000-0000-4000-8000-000000000001',now=20000
const row={id:'00000000-0000-4000-8000-000000000002',kind:'document',title:'SOP',body:'Escalation owner: Team A',revision:1,updated_at:new Date(1000).toISOString(),expires_at:new Date(30000).toISOString()}
const other={...row,id:'00000000-0000-4000-8000-000000000003',kind:'meeting',title:'Meeting',body:'Escalation owner: Team B'}
const run=(rows=[row],query='escalation')=>projectStoredSources({scope,actor:'-123',now,rows,query})
assert.equal(run().matches[0].quote,row.body)
assert.equal(run().matches[0].sourceId,row.id)
assert.equal(run().matches[0].revision,1)
assert.equal(run([row,other]).matches.length,2)
assert.ok(run([row,other]).matches.every(m=>m.reviewRequired))
assert.equal(run([row],'payroll').matches.length,0)
assert.equal(run([{...row,expires_at:new Date(now).toISOString()}]).matches.length,0)
assert.equal(run([{...row,revision:2,body:'Escalation owner: Team C'}]).matches[0].revision,2)
assert.equal(run([]).matches.length,0)
const g=buildEvidenceGraph(run([row,other]).matches)
assert.equal(g.nodes.filter(n=>n.kind==='topic').length,1)
assert.equal(g.nodes.filter(n=>n.kind==='source').length,2)
assert.equal(g.edges.length,4)
assert.throws(()=>run(Array(22).fill(row)))
console.log('stored knowledge and evidence graph: 13 assertions passed')
