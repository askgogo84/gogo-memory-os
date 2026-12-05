// Swiggy's cart names its address with a different kind of id than get_addresses. The cart is accepted only when the
// ids match, or when its own details agree with the saved address on both the tag and the written address.
import assert from 'node:assert/strict'
import { cartAtAddress } from '../lib/commerce/instamart-cart'

const saved = {id: 'a'.repeat(32), label: 'Home', addressLine: '12, 3rd Cross, Example Layout, Rajajinagar, Bengaluru 560086'}
const cart = (details: object, extra: object = {}) => ({cartId: 'c1', items: [], selectedAddress: '12345678', selectedAddressDetails: {id: '12345678', ...details}, ...extra})
assert.equal(cartAtAddress({selectedAddressDetails: {id: saved.id}}, saved), true, 'same id')
assert.equal(cartAtAddress(cart({annotation: 'Home', address: '3rd Cross, Example Layout, Rajajinagar'}), saved), true, 'tag and written address agree')
assert.equal(cartAtAddress(cart({category: 'home', flatNo: '12', area: 'Rajajinagar'}), saved), true, 'tag, flat number and area agree')
assert.equal(cartAtAddress(cart({annotation: 'Work', address: '3rd Cross, Example Layout, Rajajinagar'}), saved), false, 'another tag')
assert.equal(cartAtAddress(cart({annotation: 'Home', address: '44 MG Road, Indiranagar'}), saved), false, 'another written address')
assert.equal(cartAtAddress(cart({annotation: 'Home'}), saved), false, 'the tag alone is not enough')
assert.equal(cartAtAddress(cart({address: '3rd Cross, Example Layout, Rajajinagar'}), saved), false, 'the written address alone is not enough')
assert.equal(cartAtAddress(cart({annotation: 'Home', address: 'Road'}), saved), false, 'a short fragment is not a match')
assert.equal(cartAtAddress(cart({annotation: 'Home', address: '3rd Cross, Example Layout, Rajajinagar'}), {id: saved.id, label: 'Home'}), false, 'no saved address text to compare')
console.log('Instamart cart address fixtures passed')
