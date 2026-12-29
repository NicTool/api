import validate from '@nictool/validate'

import Zone from '../lib/zone/index.js'
import Group from '../lib/group/index.js'
import Log from '../lib/log/index.js'
import { meta } from '../lib/util.js'
import { accessFor, findRow } from '../lib/access.js'

async function usableNameservers(gid) {
  const [group] = await Group.get({ id: gid })
  return (group?.permissions?.nameserver?.usable ?? []).map(Number).filter((nsid) => nsid > 0)
}

function ZoneRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/zone/{id?}',
      options: {
        validate: {
          query: validate.zone.GET_req,
        },
        response: {
          schema: validate.zone.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const deleted = request.query.deleted === true
        const getArgs = {
          deleted,
          limit: Number.isInteger(request.query.limit) ? request.query.limit : 1000,
        }
        if (request.params.id) getArgs.id = parseInt(request.params.id, 10)
        else if (request.query.id) getArgs.id = request.query.id
        if (request.query.zone) getArgs.zone = request.query.zone
        if (request.query.gid != null) {
          const gid = Number.isInteger(request.query.gid)
            ? request.query.gid
            : parseInt(`${request.query.gid}`, 10)
          if (Number.isInteger(gid) && gid > 0) getArgs.gid = gid
        }
        if (request.query.search) getArgs.search = request.query.search
        if (Number.isInteger(request.query.offset)) getArgs.offset = request.query.offset
        if (request.query.zone_like) getArgs.zone_like = request.query.zone_like
        if (request.query.description_like) getArgs.description_like = request.query.description_like
        if (request.query.sort_by) getArgs.sort_by = request.query.sort_by
        if (request.query.sort_dir) getArgs.sort_dir = request.query.sort_dir

        const access = await accessFor(request)
        getArgs.gid = await access.gidsWithin(getArgs.gid, request.query.include_subgroups === true)
        // NicTool 2 lists a group's delegated zones with its own
        const { zones: delegated } = await access.delegatedScope()
        const alsoDelegated = delegated.length ? { also_id: delegated } : {}
        const also = getArgs.gid.includes(access.gid) ? alsoDelegated : {}
        Object.assign(getArgs, also)

        const countArgs = {
          deleted,
          ...(getArgs.id ? { id: getArgs.id } : {}),
          ...(getArgs.zone ? { zone: getArgs.zone } : {}),
          gid: getArgs.gid,
          ...also,
          ...(getArgs.search ? { search: getArgs.search } : {}),
          ...(getArgs.zone_like ? { zone_like: getArgs.zone_like } : {}),
          ...(getArgs.description_like ? { description_like: getArgs.description_like } : {}),
        }

        const [zones, filtered, total] = await Promise.all([
          Zone.get(getArgs),
          Zone.count(countArgs),
          Zone.count({
            deleted,
            gid: access.gids,
            ...alsoDelegated,
            ...(getArgs.id ? { id: getArgs.id } : {}),
          }),
        ])

        return h
          .response({
            zone: zones,
            meta: {
              api: meta.api,
              msg: `here's your zone(s)`,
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
      path: '/zone',
      options: {
        validate: {
          payload: validate.zone.POST,
        },
        response: {
          schema: validate.zone.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const zone = { ...request.payload }
        const access = await accessFor(request)
        access.requireCreate('zone', zone.gid)
        await access.requireNameservers(zone.nameservers)
        // NicTool 2 offered the group's usable nameservers as a new zone's default
        const defaulted = zone.nameservers === undefined
        if (defaulted) zone.nameservers = await usableNameservers(zone.gid)
        const id = await Zone.create(zone, { skipDeadNameservers: defaulted })

        const zones = await Zone.get({ id })
        if (zones[0]) await Log.zone(access.uid, { zone: zones[0] })

        return h
          .response({
            zone: zones,
            meta: {
              api: meta.api,
              msg: `the zone was created`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/zone/{id}',
      options: {
        validate: {
          payload: validate.zone.PUT,
        },
        response: {
          schema: validate.zone.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        const { zone: current, grant } = await access.requireZone(id)
        access.requireZoneChange(current, grant, request.payload ?? {})
        await access.requireNameservers(request.payload?.nameservers, current.nameservers)

        await Zone.put({ ...request.payload, id })

        const updated = await Zone.get({ id })
        await Log.zone(access.uid, async () => ({ zone: await findRow(Zone, id), previous: current }))
        return h.response({ zone: updated, meta: { api: meta.api, msg: `the zone was updated` } }).code(200)
      },
    },
    {
      method: 'GET',
      path: '/zone/{id}/ns',
      options: {
        response: {
          schema: validate.zone.GET_ns_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const zid = parseInt(request.params.id, 10)

        const access = await accessFor(request)
        const zone = await findRow(Zone, zid)
        const nsRows = zone && (await access.zoneGrant(zone)) ? await Zone.nameserversFor(zid) : []

        const ns = nsRows.map((row) => {
          const zoneFqdn = row.zone.endsWith('.') ? row.zone : `${row.zone}.`
          const dname = row.name.endsWith('.') ? row.name : `${row.name}.`
          return { owner: zoneFqdn, ttl: row.ttl, dname }
        })

        return h.response({ ns, meta: { api: meta.api, msg: `here are the NS records` } }).code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/zone/{id}',
      options: {
        validate: {
          query: validate.zone.DELETE,
        },
        response: {
          schema: validate.zone.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const zones = await Zone.get({
          deleted: request.query.deleted === true,
          id: parseInt(request.params.id, 10),
          gid: access.gids,
        })

        if (zones.length === 0) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `I couldn't find that zone`,
              },
            })
            .code(404)
        }

        access.require('zone', 'delete')
        await Zone.delete({
          id: zones[0].id,
          deleted: 1,
        })
        const previous = { ...zones[0], deleted: request.query.deleted === true }
        await Log.zone(access.uid, { zone: { ...previous, deleted: true }, previous })

        return h
          .response({
            zone: zones,
            meta: {
              api: meta.api,
              msg: `I deleted that zone`,
            },
          })
          .code(200)
      },
    },
  ])
}

export default ZoneRoutes

export { Zone, ZoneRoutes }
