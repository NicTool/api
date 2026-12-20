import validate from '@nictool/validate'

import Permission from '../lib/permission/index.js'
import { meta } from '../lib/util.js'
import { accessFor } from '../lib/access.js'

function PermissionRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/permission/{id}',
      options: {
        validate: {
          query: validate.permission.GET_req,
        },
        response: {
          schema: validate.permission.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const getArgs = {
          deleted: request.query.deleted === true ? 1 : 0,
          id: parseInt(request.params.id, 10),
        }

        const access = await accessFor(request)
        const found = await Permission.get(getArgs)
        const permission = found && (await access.canReadPermission(found)) ? found : undefined

        return h
          .response({
            permission,
            meta: {
              api: meta.api,
              msg: `here's your permission`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/permission',
      options: {
        validate: {
          payload: validate.permission.POST,
        },
        response: {
          schema: validate.permission.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const payload = structuredClone(request.payload ?? {})
        // v2 stores 0 for no user, so the store would take this for a group's permission
        if (!payload.user?.id) delete payload.user?.id
        const target = { uid: payload.user?.id, gid: payload.group?.id }
        const access = await accessFor(request)
        if (target.uid || target.gid) await access.requirePermissionChange(target, payload)
        const pid = await Permission.create(payload)

        const permission = await Permission.get({ id: pid })

        return h
          .response({
            permission,
            meta: {
              api: meta.api,
              msg: `the permission was created`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'DELETE',
      path: '/permission/{id}',
      options: {
        validate: {
          query: validate.permission.DELETE,
          failAction: 'log',
        },
        response: {
          schema: validate.permission.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const permission = await Permission.get({
          deleted: request.query.deleted === true ? 1 : 0,
          id: parseInt(request.params.id, 10),
        })

        const access = await accessFor(request)
        if (!permission || !(await access.canReadPermission(permission))) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `I couldn't find that permission`,
              },
            })
            .code(404)
        }

        await access.requirePermissionChange({ uid: permission.user?.id, gid: permission.group?.id })
        await Permission.delete({
          id: permission.id,
          deleted: 1,
        })

        return h
          .response({
            permission,
            meta: {
              api: meta.api,
              msg: `I deleted that permission`,
            },
          })
          .code(200)
      },
    },
  ])
}

export default PermissionRoutes

export { Permission, PermissionRoutes }
