import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'

import Group from '../../group/index.js'
import LogBase from './base.js'

class MemoryLog extends LogBase {
  constructor() {
    super()
    this.rows = []
  }

  async insert(table, row) {
    this.rows.push({ table, ...row })
    return this.rows.length
  }

  async nameserverTypeId(type) {
    return { nsd: 4, knot: 7 }[type]
  }
}

const zone = { id: 7, gid: 3, zone: 'example.com' }
const record = { id: 11, zid: 7, owner: 'www', ttl: 3600, type: 'A', address: '192.0.2.1' }

// the patterns NicTool 2's BIND nsupdate export reads from a description
const NSUPDATE_NAME = /changed\sname\sfrom\s'((\w|\.|:|-)*)'\s/
const NSUPDATE_ADDRESS = /changed\saddress\sfrom\s'((\w|:|\.|-)*)'\s/
const NSUPDATE_DELETE = /deleted\srecord/

describe('LogBase', () => {
  let log
  beforeEach(() => {
    log = new MemoryLog()
  })

  const global = () => log.rows.filter((row) => row.table === 'user_global_log')

  it('logs a delegation as NicTool 2 does, and an edit that changed nothing not at all', async (t) => {
    t.mock.method(Group, 'get', async ({ id }) => [{ id, name: 'to.example.com' }])
    const delegation = { gid: 9, oid: 7, type: 'ZONE', perm_write: true, perm_delete: true }
    const change = (more) => ({ delegation, username: 'alice', zone, ...more })
    await log.delegation(5, change())
    await log.delegation(5, change({ previous: delegation }))
    await log.delegation(
      5,
      change({ delegation: { ...delegation, perm_write: false }, previous: delegation }),
    )
    await log.delegation(5, change({ removed: true }))

    const detail = log.rows.filter((row) => row.table === 'delegate_log')
    assert.deepEqual(
      detail.map((row) => [row.action, row.nt_user_name, row.perm_write, row.perm_delegate]),
      [
        ['delegated', 'alice', 1, 0],
        ['modified', 'alice', 0, 0],
        ['deleted', 'alice', 1, 0],
      ],
    )
    assert.deepEqual(
      global().map((row) => [row.action, row.description, row.title, row.target_id, row.target_name]),
      [
        ['delegated', 'initial delegation', 'example.com', 9, 'to.example.com'],
        ['modified delegation', "changed perm_write from '1' to '0'", 'example.com', 9, 'to.example.com'],
        ['removed delegation', 'removed delegation', 'example.com', 9, 'to.example.com'],
      ],
    )
  })

  it('links each global entry to the row it describes', async () => {
    await log.zoneRecord(5, { record, zone })
    const [detail, entry] = log.rows
    assert.equal(detail.table, 'zone_record_log')
    assert.equal(entry.log_entry_id, 1)
    assert.equal(entry.object, 'zone_record')
    assert.equal(entry.object_id, 11)
    assert.equal(entry.nt_user_id, 5)
    assert.equal(entry.timestamp, detail.timestamp)
  })

  it('titles a record with its full name', async () => {
    await log.zoneRecord(5, { record, zone })
    await log.zoneRecord(5, { record: { ...record, owner: 'mail.example.com.' }, zone })
    assert.deepEqual(
      global().map((row) => row.title),
      ['www.example.com.', 'mail.example.com.'],
    )
  })

  it('describes an edit the way the nsupdate export reads it', async () => {
    const edited = { ...record, owner: 'web', address: '192.0.2.2' }
    await log.zoneRecord(5, { record: edited, previous: record, zone })

    const [entry] = global()
    assert.equal(entry.action, 'modified')
    assert.equal(
      entry.description,
      "changed name from 'www' to 'web', changed address from '192.0.2.1' to '192.0.2.2'",
    )
    assert.equal(entry.description.match(NSUPDATE_NAME)[1], 'www')
    assert.equal(entry.description.match(NSUPDATE_ADDRESS)[1], '192.0.2.1')
    assert.equal(log.rows[0].address, '192.0.2.2')
  })

  it('logs a deletion the nsupdate export recognizes', async () => {
    await log.zoneRecord(5, { record: { ...record, deleted: true }, previous: record, zone })
    const [entry] = global()
    assert.equal(entry.action, 'deleted')
    assert.equal(entry.description, 'deleted record from example.com')
    assert.match(entry.description, NSUPDATE_DELETE)
  })

  it('logs a recovery with the settings it brought back', async () => {
    const mx = { ...record, type: 'MX', exchange: 'mail.example.com.', preference: 10 }
    await log.zoneRecord(5, { record: mx, previous: { ...mx, deleted: true }, zone })
    const [entry] = global()
    assert.equal(entry.action, 'recovered')
    assert.equal(entry.description, 'recovered previous settings (MX 10 mail.example.com.)')
  })

  it('logs nothing for an edit that changed nothing', async () => {
    await log.zoneRecord(5, { record: { ...record }, previous: record, zone })
    await log.zone(5, { zone: { ...zone }, previous: zone })
    assert.deepEqual(log.rows, [])
  })

  it('names a changed description without its text', async () => {
    await log.zone(5, { zone: { ...zone, description: 'new' }, previous: { ...zone, description: 'old' } })
    assert.equal(global()[0].description, 'changed description')
  })

  it('logs a zone in its full state, as NicTool 2 does', async () => {
    const full = { ...zone, mailaddr: 'hostmaster.example.com.', serial: 2, ttl: 3600 }
    await log.zone(5, { zone: full, previous: { ...full, serial: 1 } })
    const [detail, entry] = log.rows
    assert.equal(detail.table, 'zone_log')
    assert.deepEqual(
      [detail.nt_zone_id, detail.nt_group_id, detail.zone, detail.mailaddr, detail.serial],
      [7, 3, 'example.com', 'hostmaster.example.com.', 2],
    )
    assert.equal(entry.description, "changed serial from '1' to '2'")
    assert.equal(entry.title, 'example.com')
  })

  it('reports a failed write without throwing', async (t) => {
    const errors = t.mock.method(console, 'error', () => {})
    log.insert = async () => {
      throw new Error('disk full')
    }
    await log.zoneRecord(5, { record, zone })
    assert.match(errors.mock.calls[0].arguments[0], /disk full/)
  })

  it('logs a record moved to another zone', async () => {
    await log.zoneRecord(5, { record: { ...record, zid: 9 }, previous: record, zone })
    assert.equal(global()[0].description, "changed nt_zone_id from '7' to '9'")
    assert.equal(log.rows[0].nt_zone_id, 9)
  })

  it('reports a failed lookup of the change without throwing', async (t) => {
    const errors = t.mock.method(console, 'error', () => {})
    await log.zone(5, async () => {
      throw new Error('connection lost')
    })
    assert.match(errors.mock.calls[0].arguments[0], /connection lost/)
  })

  it('cuts a long description between characters, not inside one', async () => {
    const data = `${'x'.repeat(221)}\u{1F600}${'x'.repeat(50)}`
    await log.zoneRecord(5, {
      record: { ...record, type: 'TXT', data },
      previous: { ...record, type: 'TXT', data: 'short' },
      zone,
    })
    const { description } = global()[0]
    assert.equal([...description].length, 255)
    assert.ok(description.isWellFormed())
  })

  it('cuts a description to the 255 characters its column holds', async () => {
    const long = 'x'.repeat(300)
    await log.zoneRecord(5, {
      record: { ...record, type: 'TXT', data: long },
      previous: { ...record, type: 'TXT', data: 'short' },
      zone,
    })
    assert.equal(global()[0].description.length, 255)
  })

  it('logs a top-level group under itself, as its parent 0 is no group', async () => {
    await log.group(5, { group: { id: 30, parent_gid: 0, name: 'top' } })
    assert.deepEqual([log.rows[0].nt_group_id, log.rows[0].modified_group_id], [30, 30])
    await log.group(5, { group: { id: 31, parent_gid: 30, name: 'child' } })
    assert.deepEqual([log.rows[2].nt_group_id, log.rows[2].modified_group_id], [30, 31])
  })

  it('logs a recovery as a modification, the only action those tables allow', async () => {
    const user = { id: 40, gid: 3, username: 'u', email: 'u@example.com' }
    await log.user(5, { user, previous: { ...user, deleted: true } })
    assert.deepEqual(
      global().map((row) => [row.action, row.description]),
      [['modified', 'recovered user']],
    )
  })

  it('logs a deletion alone, whatever else the row shows', async () => {
    const ns = { id: 50, gid: 3, name: 'ns1.example.com.', type: 'nsd', address: '192.0.2.53' }
    await log.nameserver(5, { nameserver: { ...ns, address: '192.0.2.54', deleted: true }, previous: ns })
    assert.deepEqual(
      global().map((row) => [row.action, row.description]),
      [['deleted', 'deleted nameserver']],
    )
  })

  it("names a nameserver's export type by its id, as NicTool 2 stores it", async () => {
    const ns = { id: 50, gid: 3, name: 'ns1.example.com.', type: 'nsd', export: { serials: true } }
    await log.nameserver(5, { nameserver: { ...ns, type: 'knot' }, previous: ns })
    assert.equal(global()[0].description, "changed export_type_id from '4' to '7'")
    assert.deepEqual([log.rows[0].export_type_id, log.rows[0].export_serials], [7, 1])
  })

  it('never writes a password, and says when one changed', async () => {
    const user = { id: 40, gid: 3, username: 'u', password: 'hash', pass_salt: 'salt' }
    await log.user(5, { user, previous: user, passwordChanged: true })
    assert.equal(global()[0].description, 'changed password')
    assert.ok(log.rows.every((row) => !('password' in row) && !('pass_salt' in row)))
  })
})
