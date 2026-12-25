import validate from '@nictool/validate'

import Group from '../lib/group/index.js'
import User from '../lib/user/index.js'
import Zone from '../lib/zone/index.js'
import { meta } from '../lib/util.js'
import { accessFor, findRow } from '../lib/access.js'
import Log from '../lib/log/index.js'

async function stillHolds(id) {
  const [zoneCount, userCount, subgroups] = await Promise.all([
    Zone.count({ gid: id }),
    User.count({ gid: id }),
    Group.get({ parent_gid: id }),
  ])
  if (zoneCount > 0) return 'zones'
  if (userCount > 0) return 'users'
  if (subgroups.length > 0) return 'subgroups'
}

function refuseDelete(h, held) {
  return h.response({ error: `Cannot delete group: active ${held} still exist.` }).code(409)
}

function GroupRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/group',
      options: {
        validate: {
          query: validate.group.GET_list_req,
        },
        response: {
          schema: validate.group.GET_list_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const getArgs = {
          deleted: request.query.deleted === true ? 1 : 0,
          include_subgroups: request.query.include_subgroups === true,
        }
        if (request.query.parent_gid !== undefined) getArgs.parent_gid = request.query.parent_gid
        if (request.query.name !== undefined) getArgs.name = request.query.name

        const access = await accessFor(request)
        const groups = (await Group.get(getArgs)).filter((g) => access.covers(g.id))

        return h.response({ group: groups, meta: { api: meta.api, msg: `here are your groups` } }).code(200)
      },
    },
    {
      method: 'GET',
      path: '/group/{id}',
      options: {
        validate: {
          query: validate.group.GET_req,
        },
        response: {
          schema: validate.group.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const found = await Group.get({
          deleted: request.query.deleted ?? 0,
          id: parseInt(request.params.id, 10),
          include_subgroups: request.query.include_subgroups === true,
        })
        const groups = found.filter((g) => access.covers(g.id))

        // Return an array like the other object types (zone/nameserver/user/
        // zone_record) rather than a bare object, for a consistent API contract.
        return h
          .response({
            group: groups,
            meta: {
              api: meta.api,
              msg: `here's your group(s)`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/group',
      options: {
        validate: {
          payload: validate.group.POST,
        },
        response: {
          schema: validate.group.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        await access.requireNewGroup(request.payload)
        const gid = await Group.create(request.payload)

        const groups = await Group.get({ id: gid })
        if (groups[0]) await Log.group(access.uid, { group: groups[0] })

        return h
          .response({
            group: groups,
            meta: {
              api: meta.api,
              msg: `I created this group`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/group/{id}',
      options: {
        validate: {
          payload: validate.group.PUT,
        },
        response: {
          schema: validate.group.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        await access.requireGroupChange(id, request.payload ?? {})
        const held = request.payload?.deleted ? await stillHolds(id) : undefined
        if (held) return refuseDelete(h, held)
        const previous = await findRow(Group, id)
        await Group.put({ ...request.payload, id })

        const groups = await Group.get({ id })
        await Log.group(access.uid, async () => ({ group: await findRow(Group, id), previous }))

        return h
          .response({
            group: groups,
            meta: {
              api: meta.api,
              msg: `I updated this group`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/group/{id}',
      options: {
        validate: {
          query: validate.group.DELETE,
        },
        response: {
          schema: validate.group.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        await access.requireGroupChange(id, { deleted: true })
        const groups = await Group.get({ id })
        /* c8 ignore next 10 */
        if (groups.length !== 1) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `No unique group match`,
              },
            })
            .code(204)
        }

        const held = await stillHolds(id)
        if (held) return refuseDelete(h, held)

        await Group.delete({ id: groups[0].id })
        await Log.group(access.uid, { group: { ...groups[0], deleted: true }, previous: groups[0] })
        delete groups[0].gid

        return h
          .response({
            group: groups,
            meta: {
              api: meta.api,
              msg: `I deleted that group`,
            },
          })
          .code(200)
      },
    },
  ])
}

export default GroupRoutes
