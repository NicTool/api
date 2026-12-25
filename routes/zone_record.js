import validate from '@nictool/validate'

import ZoneRecord from '../lib/zone_record/index.js'
import Zone from '../lib/zone/index.js'
import Log from '../lib/log/index.js'
import { meta } from '../lib/util.js'
import { accessFor, findRow } from '../lib/access.js'

async function zoneRecordResponseFailAction(request, h, err) {
  const detail = err?.details?.find(
    (d) => Array.isArray(d.path) && d.path[0] === 'zone_record' && d.path[2] === 'owner',
  )

  if (detail) {
    const index = detail.path[1]
    const badRecord = request.response?.source?.zone_record?.[index]

    if (badRecord) {
      let zoneName = 'unknown'
      if (Number.isInteger(badRecord.zid)) {
        const zones = await Zone.get({ id: badRecord.zid, deleted: 0 })
        if (zones.length > 0) zoneName = zones[0].zone
      }

      err.message = `${err.message}. Invalid zone record owner for zone "${zoneName}" (zone id: ${badRecord.zid ?? 'unknown'}, record id: ${badRecord.id ?? 'unknown'}, owner: "${badRecord.owner ?? 'unknown'}")`
    }
  }

  throw err
}

function ZoneRecordRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/zone_record/{id?}',
      options: {
        validate: {
          query: validate.zone_record.GET_req,
        },
        response: {
          schema: validate.zone_record.GET_res,
          failAction: zoneRecordResponseFailAction,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const deleted = request.query.deleted === true ? 1 : 0
        const access = await accessFor(request)
        const { wholeZones, records } = await access.delegatedScope()
        // a zone delegated whole brings all its records, a record delegated alone only itself
        const also = wholeZones.length || records.length ? { also: { zid: wholeZones, id: records } } : {}
        const getArgs = {
          deleted,
          gid: access.gids,
          ...also,
          limit: Number.isInteger(request.query.limit) ? request.query.limit : 1000,
        }
        if (request.params.id) getArgs.id = parseInt(request.params.id, 10)
        if (request.query.zid) getArgs.zid = parseInt(request.query.zid, 10)
        if (request.query.search) getArgs.search = request.query.search
        if (Number.isInteger(request.query.offset)) getArgs.offset = request.query.offset
        if (request.query.sort_by) getArgs.sort_by = request.query.sort_by
        if (request.query.sort_dir) getArgs.sort_dir = request.query.sort_dir

        const scope = getArgs.id ? { id: getArgs.id } : getArgs.zid ? { zid: getArgs.zid } : {}
        // NicTool 2 lists records only by zone, so a deleted zone's records,
        // which keep deleted=0, never showed up as live.
        if (!getArgs.id && !getArgs.zid && !deleted) {
          scope.zone_deleted = false
          getArgs.zone_deleted = false
        }
        const countArgs = {
          deleted,
          gid: access.gids,
          ...also,
          ...scope,
          ...(getArgs.search ? { search: getArgs.search } : {}),
        }
        const totalArgs = { deleted, gid: access.gids, ...also, ...scope }

        const [zrs, filtered, total] = await Promise.all([
          ZoneRecord.get(getArgs),
          ZoneRecord.count(countArgs),
          ZoneRecord.count(totalArgs),
        ])

        return h
          .response({
            zone_record: zrs,
            meta: {
              api: meta.api,
              msg: `here's your zone record(s)`,
              pagination: {
                total,
                filtered,
                limit: getArgs.limit,
                offset: getArgs.offset ?? 0,
              },
            },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/zone_record',
      options: {
        validate: {
          payload: validate.zone_record.POST,
        },
        response: {
          schema: validate.zone_record.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const zone = await access.requireRecordCreate(request.payload.zid)
        const id = await ZoneRecord.create(request.payload)

        const zrs = await ZoneRecord.get({ id })
        if (zrs[0]) await Log.zoneRecord(access.uid, { record: zrs[0], zone })

        return h
          .response({
            zone_record: zrs,
            meta: {
              api: meta.api,
              msg: `the zone record was created`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/zone_record/{id}',
      options: {
        validate: {
          payload: validate.zone_record.PUT,
        },
        response: {
          schema: validate.zone_record.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        const [live] = await ZoneRecord.get({ id })
        const found = await access.findRecord(live)

        if (!found) {
          return h.response({ meta: { api: meta.api, msg: `I couldn't find that zone record` } }).code(404)
        }

        const changes = request.payload ?? {}
        const current = { ...found.record, deleted: false }
        access.requireRecordChange(current, found.grant, changes)
        if (found.grant.own && changes.zid !== undefined && changes.zid !== current.zid) {
          await access.requireRow(Zone, 'zone', changes.zid)
          access.require('zonerecord', 'create')
        }
        await ZoneRecord.put({ ...changes, id })

        const updated = await ZoneRecord.get({ id })
        await logRecordChange(access.uid, found.record, () => findRow(ZoneRecord, id))
        return h
          .response({
            zone_record: updated,
            meta: { api: meta.api, msg: `the zone record was updated` },
          })
          .code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/zone_record/{id}',
      options: {
        validate: {
          query: validate.zone_record.DELETE,
        },
        response: {
          schema: validate.zone_record.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const zrs = await ZoneRecord.get({
          deleted: request.query.deleted === true ? 1 : 0,
          id: parseInt(request.params.id, 10),
        })
        const found = await access.findRecord(zrs[0])

        if (!found) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `I couldn't find that zone record`,
              },
            })
            .code(404)
        }

        access.requireRecordDelete(found.grant)
        await ZoneRecord.delete({
          id: zrs[0].id,
          deleted: 1,
        })

        const deletedZrs = await ZoneRecord.get({
          id: zrs[0].id,
          deleted: true,
        })
        await logRecordChange(access.uid, zrs[0], () => deletedZrs[0] && { ...deletedZrs[0], deleted: true })

        return h
          .response({
            zone_record: deletedZrs,
            meta: {
              api: meta.api,
              msg: `I deleted that zone record`,
            },
          })
          .code(200)
      },
    },
  ])
}

function logRecordChange(uid, previous, findRecord) {
  return Log.zoneRecord(uid, async () => {
    const record = await findRecord()
    return { record, previous, zone: record && (await findRow(Zone, record.zid)) }
  })
}

export default ZoneRecordRoutes

export { ZoneRecord, ZoneRecordRoutes }
