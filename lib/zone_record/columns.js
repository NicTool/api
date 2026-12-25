import * as RR from '@nictool/dns-resource-record'
import { applyMap, getMap } from '@nictool/dns-resource-record'

/** A record in NicTool 2's nt_zone_record columns, with v3's id, zid and owner names. */
export function objectToDb(obj) {
  obj = JSON.parse(JSON.stringify(obj))

  const map = getMap(obj.type)
  if (map) applyMap(obj, map)

  obj.type_id = RR.typeMap[obj.type]
  delete obj.type

  return obj
}
