import validate from '@nictool/validate'

import { accessFor } from '../lib/access.js'
import Log from '../lib/log/index.js'
import { meta } from '../lib/util.js'

const listControls = ({ search, exact_match, limit, offset, sort_by, sort_dir }) => ({
  search,
  exact_match,
  limit,
  offset,
  sort_by,
  sort_dir,
})

async function respond(h, kind, args) {
  if (!Log.kept) {
    return h.response({ log: [], meta: { api: meta.api, msg: 'history is kept only on MySQL' } }).code(501)
  }
  const { log, total } = await Log.list(kind, args)
  return h
    .response({
      log,
      meta: {
        api: meta.api,
        msg: `here is the history`,
        pagination: { total, limit: args.limit ?? 100, offset: args.offset ?? 0 },
      },
    })
    .code(200)
}

function LogRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/log',
      options: {
        validate: { query: validate.log.GET_global_req },
        response: { schema: validate.log.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const { gid, include_subgroups, uid } = request.query
        const gids = await access.gidsWithin(gid, include_subgroups === true)
        return respond(h, 'global', { ...listControls(request.query), gids, uid })
      },
    },
    {
      method: 'GET',
      path: '/log/zone',
      options: {
        validate: { query: validate.log.GET_zone_req },
        response: { schema: validate.log.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const { gid, include_subgroups } = request.query
        const gids = await access.gidsWithin(gid, include_subgroups === true)
        return respond(h, 'zone', { ...listControls(request.query), gids })
      },
    },
    {
      method: 'GET',
      path: '/log/zone_record',
      options: {
        validate: { query: validate.log.GET_zone_record_req },
        response: { schema: validate.log.GET_res },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const { zid, id } = request.query
        const { grant } = await access.requireZone(zid)
        const args = { ...listControls(request.query), zid, zrid: id }
        // a group delegated some of the zone's records sees the history of those alone
        if (grant.records) {
          const { records } = await access.delegations()
          args.zrids = [...records].filter(([, record]) => record.zid === zid).map(([rid]) => rid)
        }
        return respond(h, 'zone_record', args)
      },
    },
  ])
}

export { LogRoutes }
