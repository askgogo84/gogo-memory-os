// 5 Dec production: instruction words must not become Gmail keywords.
import assert from 'node:assert/strict'
process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'https://fixture.supabase.co'
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'fixture'
const {extractEmailSender, workspaceSearchTerms} = await import('../lib/agent/google-workspace-read')
const terms = (text: string) => { const part = extractEmailSender(text); return {sender: part.sender, terms: workspaceSearchTerms(part.rest)} }
assert.deepEqual(terms('Find the latest email from Vercel and summarise it'), {sender: 'Vercel', terms: []})
assert.deepEqual(terms('Get the newest mail from Nithin and tell me what it says'), {sender: 'Nithin', terms: []})
assert.deepEqual(terms('find the email from Divya about the invoice'), {sender: 'Divya', terms: ['invoice']})
assert.deepEqual(workspaceSearchTerms('search my inbox for the Razorpay settlement report'), ['razorpay', 'settlement', 'report'])
console.log('Email search terms checks passed')
