import Mysql from '../../mysql.js'

import DelegationBase, { PERM_FIELDS, permsOf } from './base.js'

const columns = PERM_FIELDS.map((field) => `d.${field}`).join(', ')

class DelegationRepoMysql extends DelegationBase {
  async toGroup(gid) {
    const zones = await Mysql.execute(
      `SELECT d.nt_object_id AS zid, ${columns} FROM nt_delegate d
        WHERE d.nt_group_id = ? AND d.nt_object_type = 'ZONE' AND d.deleted = 0`,
      [gid],
    )
    const records = await Mysql.execute(
      `SELECT d.nt_object_id AS id, r.nt_zone_id AS zid, ${columns} FROM nt_delegate d
        JOIN nt_zone_record r ON r.nt_zone_record_id = d.nt_object_id
        WHERE d.nt_group_id = ? AND d.nt_object_type = 'ZONERECORD' AND d.deleted = 0`,
      [gid],
    )
    return {
      zones: new Map(zones.map((row) => [row.zid, permsOf(row)])),
      records: new Map(records.map((row) => [row.id, { ...permsOf(row), zid: row.zid }])),
    }
  }
}

export default DelegationRepoMysql
