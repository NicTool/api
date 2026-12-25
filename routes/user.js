import validate from '@nictool/validate'

import User from '../lib/user/index.js'
import Credentials from '../lib/user/credentials.js'
import { meta } from '../lib/util.js'
import { accessFor, findRow } from '../lib/access.js'
import Log from '../lib/log/index.js'
import Config from '../lib/config.js'
import { clientAddress, loginLimit } from '../lib/login-limit.js'

const httpCfg = await Config.get('http')
const limit = loginLimit(httpCfg.login)

const editorIsAdmin = (request) => User.isAdmin(request.auth.credentials.user.id)

function refuseAdminChange(h) {
  const message = 'only an admin can change is_admin'
  return h.response({ statusCode: 403, error: 'Forbidden', message }).code(403)
}

function refusePassword(h, message) {
  return h.response({ statusCode: 400, error: 'Bad Request', message }).code(400)
}

async function hasAdminFlag(id) {
  const users = [...(await User.get({ id })), ...(await User.get({ id, deleted: true }))]
  return users.some((u) => u.is_admin)
}

function UserRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/user',
      options: {
        validate: {
          query: validate.user.GET_req,
        },
        response: {
          schema: validate.user.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const gid = request.query.gid ?? access.gid
        const getArgs = {
          gid,
          deleted: request.query.deleted ?? false,
          include_subgroups: request.query.include_subgroups === true,
        }

        const users = (await User.get(getArgs)).filter((u) => access.covers(u.gid))
        for (const u of users) delete u.gid

        return h
          .response({
            user: users,
            meta: {
              api: meta.api,
              msg: `users in group`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'GET',
      path: '/user/{id}',
      options: {
        validate: {
          query: validate.user.GET_req,
        },
        response: {
          schema: validate.user.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        const found = await User.get({
          deleted: request.query.deleted ?? 0,
          id: parseInt(request.params.id, 10),
        })
        const users = found.filter((u) => access.covers(u.gid))

        if (users.length !== 1) {
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `No unique user match`,
              },
            })
            .code(204)
        }

        const gid = parseInt(users[0].gid, 10)
        delete users[0].gid

        return h
          .response({
            user: users,
            group: { id: gid },
            meta: {
              api: meta.api,
              msg: `here's your user`,
            },
          })
          .code(200)
      },
    },
    {
      method: 'POST',
      path: '/user',
      options: {
        validate: {
          payload: validate.user.POST,
        },
        response: {
          schema: validate.user.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const access = await accessFor(request)
        await access.requireNewUser(request.payload)
        if (request.payload.is_admin && !(await editorIsAdmin(request))) return refuseAdminChange(h)

        const uid = await User.create(request.payload)
        if (!uid) {
          console.log(`POST /user oops`) // TODO
        }

        const users = await User.get({ id: uid })
        await Log.user(access.uid, { user: users[0] })
        const group = { id: users[0].gid }
        delete users[0].gid

        return h
          .response({
            user: users,
            group,
            meta: {
              api: meta.api,
              msg: `I created this user`,
            },
          })
          .code(201)
      },
    },
    {
      method: 'PUT',
      path: '/user/{id}',
      options: {
        validate: {
          payload: validate.user.PUT,
        },
        response: {
          schema: validate.user.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const { current_password: currentPassword, ...payload } = request.payload ?? {}
        const args = { ...payload, id }

        const access = await accessFor(request)
        await access.requireUserChange(id, payload)

        if (args.password && !(await editorIsAdmin(request))) {
          if (currentPassword === undefined) return refusePassword(h, 'current password is required')
          const address = clientAddress(request, httpCfg.trustedProxies)
          const identity = `uid:${id}`
          const wait = limit.attempt(address, identity)
          if (wait) {
            const message = 'too many wrong passwords, try again later'
            return h
              .response({ statusCode: 429, error: 'Too Many Requests', message })
              .code(429)
              .header('Retry-After', wait)
          }
          let valid
          try {
            valid = await User.checkPassword({ id, password: currentPassword })
          } finally {
            if (valid !== false) limit.release(address, identity)
          }
          if (valid === undefined) {
            return h.response({ meta: { api: meta.api, msg: `user not found` } }).code(404)
          }
          if (!valid) return refusePassword(h, 'current password is incorrect')
        }

        if (args.is_admin !== undefined && !(await editorIsAdmin(request))) {
          if (args.is_admin !== (await hasAdminFlag(id))) return refuseAdminChange(h)
          // Writing it back could undo a concurrent change by an admin
          delete args.is_admin
        }

        // no salt passed: a password change always gets a fresh one
        if (args.password) {
          Object.assign(args, await Credentials.forStorage(args.password))
        }

        const previous = await findRow(User, id)
        await User.put(args)

        const users = await User.get({ id })
        await Log.user(access.uid, async () => ({
          user: await findRow(User, id),
          previous,
          passwordChanged: Boolean(args.password),
        }))
        if (!users.length) {
          return h.response({ meta: { api: meta.api, msg: `user not found` } }).code(404)
        }
        delete users[0].gid

        return h
          .response({
            user: users,
            meta: { api: meta.api, msg: `user updated` },
          })
          .code(200)
      },
    },
    {
      method: 'DELETE',
      path: '/user/{id}',
      options: {
        validate: {
          query: validate.user.DELETE,
        },
        response: {
          schema: validate.user.GET_res,
        },
        tags: ['api'],
      },
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10)
        const access = await accessFor(request)
        await access.requireUserChange(id, { deleted: true })
        const users = await User.get({ id })
        if (users.length !== 1) {
          /* c8 ignore next 8 */
          return h
            .response({
              meta: {
                api: meta.api,
                msg: `No unique user match`,
              },
            })
            .code(204)
        }

        await User.delete({ id: users[0].id })
        await Log.user(access.uid, { user: { ...users[0], deleted: true }, previous: users[0] })

        delete users[0].gid

        return h
          .response({
            user: users,
            meta: {
              api: meta.api,
              msg: `I deleted that user`,
            },
          })
          .code(200)
      },
    },
  ])
}

export default UserRoutes

export { User, UserRoutes }
