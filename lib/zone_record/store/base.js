import { isDeepStrictEqual } from 'node:util'

import * as RR from '@nictool/dns-resource-record'
import { lowercaseName } from '@nictool/dns-resource-record'

import { StoreConflictError, StoreInvalidError } from '../../store/error.js'
import { canonicalZoneName } from '../../zone/store/base.js'

/**
 * Zone Record domain class – pure contract, no persistence knowledge.
 *
 * All zone repository classes must extend this class and implement:
 *   get(args)     → object[]
 *   count(args)   → number
 *   create(args, options) → number  (zoneId)
 *   put(args)     → boolean
 *   delete(args)  → boolean
 *   destroy(args) → boolean
 */
class ZoneRecordBase {
  constructor(args = {}) {
    this.debug = args?.debug ?? false
  }

  async get(_args) {
    throw new Error('get() not implemented by this repo')
  }

  async count(_args) {
    throw new Error('count() not implemented by this repo')
  }

  async create(_args, _options) {
    throw new Error('create() not implemented by this repo')
  }

  async put(_args) {
    throw new Error('put() not implemented by this repo')
  }

  async delete(_args) {
    throw new Error('delete() not implemented by this repo')
  }

  async destroy(_args) {
    throw new Error('destroy() not implemented by this repo')
  }

  disconnect() {
    // noop by default
  }
}

export default ZoneRecordBase

export function rdataFields(type) {
  return (RR[type]?.rdataFields ?? ['address']).map((f) => (Array.isArray(f) ? f[0] : f))
}

function nameFields(record) {
  const fields = (RR[record.type]?.rdataFields ?? [])
    .filter((entry) => Array.isArray(entry) && entry[1] === 'fqdn')
    .map(([field]) => field)
  // RFC 4025 §2.3: gateway type 3 is a domain name
  if (record.type === 'IPSECKEY' && Number(record['gateway type']) === 3) fields.push('gateway')
  return fields
}

// RFC 4343: names match case-insensitively, so they are stored in one case
export function withCanonicalNames(record) {
  const out = { ...record }
  for (const f of ['owner', ...nameFields(record)]) {
    if (typeof out[f] === 'string') out[f] = lowercaseName(out[f])
  }
  return out
}

// the field a type's rdata can't do without, if it has one
export function mainField(type) {
  return RR.getMap(type)?.address ?? (rdataFields(type).includes('address') ? 'address' : undefined)
}

// what a type change takes off the record: the old type's rdata, and the raw
// columns a legacy row can hold without its type mapping them
function retiredFields(type) {
  return [...rdataFields(type), 'weight', 'priority', 'other']
}

// Only the fields the caller sent are canonicalized, so a put leaves a
// legacy spelling it didn't touch as it was.
export function mergeChanges(current, changes) {
  const target = mergeFields(current, changes)
  const canonical = withCanonicalNames(target)
  for (const f of Object.keys(changes)) if (f in canonical) target[f] = canonical[f]
  return target
}

// A type change drops the old type's rdata: what is stored, so the new type
// doesn't inherit it, and what the caller sends back with a whole record, so
// it doesn't return. Fields the new type uses stay as the caller sent them.
function mergeFields(current, changes) {
  const type = changes.type ?? current.type
  if (type === current.type) return { ...current, ...changes }

  const retired = retiredFields(current.type)
  const merged = { ...current }
  for (const f of retired) delete merged[f]
  const target = { ...merged, ...changes, type }
  const used = new Set(rdataFields(type))
  for (const f of retired) if (!used.has(f)) delete target[f]
  return target
}

// a missing field unpacks as an empty one
const asText = (v) => String(v ?? '')

// A packed field must come back out of its shared column as the same rdata.
// Packing may rewrite its text (RRSIG stores a type mnemonic and YYYYMMDDHHmmSS
// times), so compare what the RR class makes of each.
function garbledField(record, rr) {
  const map = RR.getMap(record.type)
  const packed = Object.values(map ?? {})
    .filter(Array.isArray)
    .flat()
  if (!packed.length) return

  const copy = { ...record }
  RR.applyMap(copy, map)
  RR.unApplyMap(copy, map)
  let stored
  try {
    stored = new RR[record.type](copy)
  } catch {
    return packed.find((f) => asText(copy[f]) !== asText(record[f])) ?? packed[0]
  }
  return packed.find((f) => asText(stored.get(f)) !== asText(rr.get(f)))
}

export function checkRecord(record) {
  if (RR.typeMap[record.type] === undefined) throw new StoreInvalidError(`unknown type ${record.type}`)
  let rr
  try {
    rr = new RR[record.type](record)
  } catch (err) {
    throw new StoreInvalidError(err.message.split('\n')[0])
  }
  const garbled = garbledField(record, rr)
  if (garbled) throw new StoreInvalidError(`${record.type}: ${garbled} can't be stored as given`)
  // dns-resource-record 1.x accepts an empty TXT data or CAA value, which no read accepts
  const main = mainField(record.type)
  if (typeof main === 'string' && [undefined, null, ''].includes(record[main])) {
    throw new StoreInvalidError(`${record.type}: ${main} is required`)
  }
}

// A deleted zone still names its records: they come back with it.
async function zoneName(zid) {
  const { default: Zone } = await import('../../zone/index.js')
  for (const deleted of [false, true]) {
    const [zone] = await Zone.get({ id: zid, deleted })
    if (zone) return zone.zone
  }
}

// A relative owner sits under its zone. The placeholder stands in when the zone is gone.
function asStored(record, zone) {
  let owner = record.owner
  if (!owner?.endsWith('.')) owner = zone ? `${owner}.${zone}.` : 'put.invalid.'
  return { ...record, owner, ttl: record.ttl ?? 0 }
}

// A type change, or a change to any rdata field, must leave a valid record.
export async function checkPut(current, record, changes, zoneOf = zoneName) {
  const changed = (f) => f in changes && !isDeepStrictEqual(changes[f], current[f])
  if (record.type === current.type && !rdataFields(record.type).some(changed)) return
  const zone = record.owner?.endsWith('.') ? undefined : await zoneOf(record.zid)
  checkRecord(asStored(record, zone))
}

// A lowercase FQDN without the root dot. A relative owner ending in its zone is
// read as absolute, as the nameservers publish it.
function ownerName(owner, zone) {
  const name = lowercaseName(String(owner ?? ''))
  if (name.endsWith('.')) return name.slice(0, -1)
  if (name === '' || name === '@') return zone
  if (name === zone || name.endsWith(`.${zone}`)) return name
  return `${name}.${zone}`
}

// Compared as the RR class canonicalizes it (IPv6 expansion, hex case...),
// or as stored when a legacy row won't construct.
function rdataOf(record, owner) {
  const fields = rdataFields(record.type)
  try {
    const rr = new RR[record.type]({ ...record, owner: `${owner}.`, ttl: record.ttl ?? 0 })
    return fields.map((f) => rr.get(f))
  } catch {
    const named = withCanonicalNames(record)
    return fields.map((f) => named[f])
  }
}

function isLive(record) {
  return !record.deleted
}

// A record the caller can see as new: created, moved, renamed, given new
// rdata, or restored.
export function takesNewIdentity(current, target) {
  if (!isLive(target)) return false
  if (!isLive(current)) return true
  const fields = ['zid', 'owner', 'type', ...rdataFields(target.type)]
  return fields.some((f) => !isDeepStrictEqual(current[f], target[f]))
}

// RFC 4035 §2.5 and §2.3: a CNAME's own signature and denial live beside it.
const BESIDE_CNAME = new Set(['RRSIG', 'NSEC'])

/**
 * A record must be named inside its zone, and a CNAME must have its name to
 * itself (RFC 1034 §3.6.2, RFC 2181 §10.1). namedAt(owner, zone) returns the
 * live records stored in record.zid at that owner, or a superset of them.
 */
export async function assertFits(record, namedAt, zoneOf = zoneName) {
  if (!isLive(record)) return
  const zone = canonicalZoneName((await zoneOf(record.zid)) ?? '')
  if (!zone) return
  const owner = ownerName(record.owner, zone)
  if (owner !== zone && !owner.endsWith(`.${zone}`)) {
    throw new StoreInvalidError(`${owner} is outside the zone ${zone}`)
  }
  if (record.type === 'CNAME' && owner === zone) {
    throw new StoreInvalidError(`a CNAME can't be at the zone apex, which holds the SOA and NS`)
  }

  const others = (await namedAt(owner, zone)).filter(
    (s) => s.id !== record.id && isLive(s) && ownerName(s.owner, zone) === owner,
  )
  const conflict = (message) => new StoreConflictError('zone record', record.id, message)
  if (record.type === 'CNAME') {
    const held = others.find((s) => !BESIDE_CNAME.has(s.type))
    if (held) throw conflict(`${owner} already has ${held.type} records, so it can't be a CNAME`)
  } else if (!BESIDE_CNAME.has(record.type) && others.some((s) => s.type === 'CNAME')) {
    throw conflict(`${owner} is a CNAME, so it can't hold ${record.type} records`)
  }
}

async function misfit(record, byOwner, zone) {
  try {
    await assertFits(
      record,
      (owner) => byOwner.get(owner) ?? [],
      () => zone,
    )
  } catch (err) {
    if (err instanceof StoreInvalidError || err instanceof StoreConflictError) return err
    throw err
  }
}

/**
 * The owner a record takes when its zone is renamed: a name at or under the
 * old zone moves under the new one, qualified or not, as ownerName reads it.
 * Other relative owners move by staying as they are; a name outside the old
 * zone (2.x data) stays where it was.
 */
export function renamedOwner(owner, from, to) {
  if (typeof owner !== 'string') return owner
  ;[from, to] = [canonicalZoneName(from), canonicalZoneName(to)]
  const dot = owner.endsWith('.') ? '.' : ''
  const name = dot ? owner.slice(0, -1) : owner
  const lower = lowercaseName(name)
  if (lower === from) return `${to}${dot}`
  if (lower.endsWith(`.${from}`)) return `${name.slice(0, -from.length)}${to}${dot}`
  return owner
}

/**
 * Records must still fit once their zone is renamed and their owners moved
 * (renamedOwner). One that didn't fit the old name either is not the rename's
 * doing.
 */
export async function assertRenameFits(records, from, to) {
  const live = records.filter(isLive)
  const moved = live.map((r) => ({ ...r, owner: renamedOwner(r.owner, from, to) }))
  const byOwner = (list, zone) => Map.groupBy(list, (r) => ownerName(r.owner, canonicalZoneName(zone)))
  const [before, after] = [byOwner(live, from), byOwner(moved, to)]
  for (const [i, record] of moved.entries()) {
    const err = await misfit(record, after, to)
    if (err && !(await misfit(live[i], before, from))) throw err
  }
}

/** The spellings an owner may be stored under: qualified or not, relative, or @. */
export function ownerSpellings(owner, zone) {
  const names = new Set([owner, `${owner}.`])
  if (owner === zone) for (const n of ['@', '']) names.add(n)
  else names.add(owner.slice(0, -(zone.length + 1)))
  return [...names]
}

// RFC 2181 §5: an RRset holds each record once, whatever the TTL. siblings are
// the records stored in record.zid.
export async function assertUnique(record, siblings, zoneOf = zoneName) {
  if (!isLive(record)) return
  const zone = canonicalZoneName((await zoneOf(record.zid)) ?? '')
  const owner = ownerName(record.owner, zone)
  const rivals = siblings.filter(
    (s) => s.id !== record.id && isLive(s) && s.type === record.type && ownerName(s.owner, zone) === owner,
  )
  if (!rivals.length) return

  const rdata = rdataOf(record, owner)
  const twin = rivals.find((s) => isDeepStrictEqual(rdataOf(s, owner), rdata))
  if (twin) {
    throw new StoreConflictError(
      'zone record',
      record.id,
      `zone record ${twin.id} is already ${owner} ${record.type} with this rdata`,
    )
  }
}
