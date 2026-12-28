import validate from '@nictool/validate'

import Nameserver from '../lib/nameserver/index.js'
import { meta } from '../lib/util.js'
import { accessFor, findRow } from '../lib/access.js'
import Log from '../lib/log/index.js'

function NameserverRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/nameserver/{id?}',
      options: {
        validate: {
          query: validate.nameserver.GET_req,
        },
        response: {
          schema: validate.nameserver.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const getArgs = {
          deleted: request.query.deleted === true ? 1 : 0,
        }
        if (request.params.id) getArgs.id = parseInt(request.params.id, 10)
        if (request.query.gid) getArgs.gid = parseInt(request.query.gid, 10)

        const access = await accessFor(request)
        const nameservers = access.visibleNameservers(await Nameserver.get(getArgs))

        return h
          .response({
            nameserver: nameservers,
            meta: {
              api: meta.api,
              msg: `here's your nameserver`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/nameserver',
      options: {
        validate: {
          payload: validate.nameserver.POST,
        },
        response: {
          schema: validate.nameserver.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        access.requireCreate('nameserver', request.payload.gid)
        const id = await Nameserver.create(request.payload)
        await Log.nameserver(access.uid, async () => ({ nameserver: await findRow(Nameserver, id) }))

        const nameservers = access.visibleNameservers(await Nameserver.get({ id }))

        return h
          .response({
            nameserver: nameservers,
            meta: {
              api: meta.api,
              msg: `the nameserver was created`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/nameserver/{id}',
      options: {
        validate: {
          payload: validate.nameserver.PUT,
        },
        response: {
          schema: validate.nameserver.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        const current = await access.requireRow(Nameserver, 'nameserver', id)
        access.requireChange('nameserver', current, request.payload ?? {})

        await Nameserver.put({ ...request.payload, id })

        const updated = access.visibleNameservers(await Nameserver.get({ id }))
        await Log.nameserver(access.uid, async () => ({
          nameserver: await findRow(Nameserver, id),
          previous: current,
        }))
        return h
          .response({ nameserver: updated, meta: { api: meta.api, msg: `the nameserver was updated` } })
          .code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/nameserver/{id}',
      options: {
        validate: {
          query: validate.nameserver.DELETE,
        },
        response: {
          schema: validate.nameserver.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const found = await Nameserver.get({
          deleted: request.query.deleted === true ? 1 : 0,
          id: parseInt(request.params.id, 10),
        })
        const nameservers = found.filter((ns) => access.covers(ns.gid))

        if (nameservers.length === 0) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `I couldn't find that nameserver`,
              },
            })
            .code(404)
        }

        access.require('nameserver', 'delete')
        await Nameserver.delete({
          id: nameservers[0].id,
          deleted: 1,
        })
        const previous = { ...nameservers[0], deleted: request.query.deleted === true }
        await Log.nameserver(access.uid, { nameserver: { ...previous, deleted: true }, previous })

        return h
          .response({
            nameserver: access.visibleNameservers(nameservers),
            meta: {
              api: meta.api,
              msg: `I deleted that nameserver`,
            },
          })
          .code(200)
      },
    },
  ])
}

export default NameserverRoutes

export { Nameserver, NameserverRoutes }
