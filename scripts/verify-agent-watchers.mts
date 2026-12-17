import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { normalizeDeadlineWatcher } from '../lib/agent/watchers'

const valid = normalizeDeadlineWatcher({
  title: 'Accelerator deadline',
  deadline: '2026-09-20T18:00:00+05:30',
  notifyBeforeHours: 48,
  delivery: 'both',
})
assert.ok(valid)
assert.equal(valid.title, 'Accelerator deadline')
assert.equal(valid.notifyBeforeHours, 48)
assert.equal(valid.delivery, 'both')
console.log('✓ valid deadline watcher')

assert.equal(normalizeDeadlineWatcher({ deadline:'2026-09-20T12:00:00Z' }), null)
console.log('✓ title is required')
assert.equal(normalizeDeadlineWatcher({ title:'Deadline', deadline:'not-a-date' }), null)
console.log('✓ valid deadline is required')

const clampedHigh = normalizeDeadlineWatcher({ title:'Long watch', deadline:'2026-12-20T12:00:00Z', notifyBeforeHours:99999, delivery:'app' })!
assert.equal(clampedHigh.notifyBeforeHours, 720)
assert.equal(clampedHigh.delivery, 'app')
console.log('✓ notify window clamps to 30 days')

const defaulted = normalizeDeadlineWatcher({ title:'Default delivery', deadline:'2026-12-20T12:00:00Z', notifyBeforeHours:0, delivery:'unknown' })!
assert.equal(defaulted.notifyBeforeHours, 24)
assert.equal(defaulted.delivery, 'both')
console.log('✓ defaults are safe')

const source = ts.createSourceFile('watchers.ts', readFileSync('lib/agent/watchers.ts', 'utf8'), ts.ScriptTarget.Latest, true)
const worker = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'processDeadlineWatcher')
assert.ok(worker)
const output = ts.transpileModule(worker.getText(source) + '\nexports.run = processDeadlineWatcher', {
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
}).outputText
const exports: {run?: Function} = {}
const updates: Array<Record<string, any>> = []
const keys: string[] = []
let deliveryState = 'pending'
let writeMatches = true
let activity = 0
runInNewContext(output, {
  exports, createHash, normalizeDeadlineWatcher, exactWatcherOwner:(value: string) => value,
  createDeadlineIdea:async(_owner: string,_condition: unknown,_id: string,key: string) => {keys.push(key)},
  deliverWatchAlert:async(params: {key: string; owner: string; requireScheduled: boolean}) => {
    assert.equal(params.owner,'101')
    assert.equal(params.key,keys.at(-1))
    assert.equal(params.requireScheduled,true)
    return {state:deliveryState,accepted:deliveryState==='read',providerId:null}
  },
  writeActivity:async() => {activity++},
  supabaseAdmin:{from:() => {
    const filters: Record<string, unknown> = {}
    const chain = {
      update:(patch: Record<string, unknown>) => {updates.push(patch);return chain},
      eq:(key: string,value: unknown) => {filters[key]=value;return chain},
      select:() => chain,
      maybeSingle:async() => {
        assert.equal(filters.telegram_id,'101')
        assert.equal(filters.active,true)
        assert.ok(filters.next_check_at)
        return {data:writeMatches?{id:'fixture'}:null,error:null}
      },
    }
    return chain
  }},
})
assert.ok(exports.run)
const due = new Date('2026-09-20T11:00:00Z')
const watcher = {id:'fixture',telegram_id:'101',condition_json:{...valid,deadline:'2026-09-20T12:00:00Z'},next_check_at:due.toISOString()}
assert.equal((await exports.run(watcher,due)).triggered,false)
assert.equal(updates.at(-1)?.last_state_json.alertDelivery.state,'pending')
assert.ok(updates.at(-1)?.next_check_at)
deliveryState = 'read'
assert.equal((await exports.run(watcher,due)).triggered,true)
assert.equal(updates.at(-1)?.active,false)
assert.equal(updates.at(-1)?.last_state_json.alertDelivery.state,'read')
assert.equal(new Set(keys).size,1)
writeMatches = false
assert.equal((await exports.run(watcher,due)).triggered,false)
assert.equal(activity,1)
console.log('✓ deadline watcher keeps one delivery key, records receipt state, and preserves a concurrent stop')

console.log('✅ Background Gogo watcher checks passed')
