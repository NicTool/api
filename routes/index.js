'use strict'

import { STATUS_CODES } from 'node:http'

import Jwt from '@hapi/jwt'
import Hapi from '@hapi/hapi'
import HapiSwagger from '@msimerson/hapi-openapi'

import Config from '../lib/config.js'
import { StoreConflictError } from '../lib/store/error.js'

import pkgJson from '../package.json' with { type: 'json' }

import GroupRoutes from './group.js'
import { User, UserRoutes } from './user.js'
import { Session, SessionRoutes } from './session.js'
import { maxAgeSec, timeSkewSec } from '../lib/session/v3.js'
import { Permission, PermissionRoutes } from './permission.js'
import { NameserverRoutes } from './nameserver.js'
import { SetupRoutes } from './setup.js'
import { ZoneRoutes } from './zone.js'
import { ZoneRecordRoutes } from './zone_record.js'
import { DelegationRoutes } from './delegation.js'
import { LogRoutes } from './log.js'

let server

async function setup() {
  await Permission.migrate()

  const httpCfg = await Config.get('http')

  server = Hapi.server({
    port: httpCfg.port,
    host: httpCfg.host,
    tls: httpCfg.tls,
    routes: {
      cors: true,
      validate: {
        failAction: async (request, h, err) => {
          if (process.env.NODE_ENV === 'production') {
            console.error('ValidationError:', err.message)
            throw err.data.defaultError
          }
          console.error(err)
          throw err
        },
        options: {
          abortEarly: false,
        },
      },
    },
  })

  await server.register(Jwt)
  // registers @hapi/inert itself for the Swagger UI's static files
  await server.register({
    plugin: HapiSwagger,
    options: {
      info: {
        title: 'NicTool API Documentation',
        version: pkgJson.version,
      },
      swagger: '2.0',
      host: httpCfg.host ? `${httpCfg.host}:${httpCfg.port}` : `localhost:${httpCfg.port}`,
      documentationPage: true,
      swaggerUI: true,
      debug: true,
      grouping: 'tags',
    },
  })

  server.auth.strategy('nt_jwt_strategy', 'jwt', {
    keys: httpCfg.jwt.key,
    verify: {
      aud: 'urn:audience:test',
      iss: 'urn:issuer:test',
      sub: false,
      nbf: true,
      exp: true,
      maxAgeSec,
      timeSkewSec,
    },
    httpAuthScheme: 'Bearer',
    headerName: 'authorization',
    validate: async (artifacts) => {
      const credentials = artifacts.decoded.payload.nt
      const session = await Session.get({ id: credentials.session.id, uid: credentials.user.id })
      if (!session) return { isValid: false }

      // v2's timeout_sessions deletes any row idle past its session_timeout,
      // so every authenticated request has to count as activity
      await Session.put({ id: session.id, last_access: true }).catch((err) => {
        console.error(`session ${session.id} activity: ${err.message}`)
      })
      return { isValid: true, credentials }
    },
  })

  server.auth.default('nt_jwt_strategy')

  server.ext('onPreResponse', (request, h) => {
    const response = request.response
    if (response?.code === 'ACCESS_REFUSED') {
      const statusCode = response.refusal
      return h
        .response({ statusCode, error: STATUS_CODES[statusCode], message: response.message })
        .code(statusCode)
    }
    if (response?.code === 'STORE_INVALID') {
      return h.response({ statusCode: 400, error: 'Bad Request', message: response.message }).code(400)
    }
    if (!(response instanceof StoreConflictError) && response?.code !== 'STORE_CONFLICT') {
      return h.continue
    }

    return h
      .response({
        statusCode: 409,
        error: 'Conflict',
        message: response.message,
      })
      .code(409)
  })

  server.route({
    method: 'GET',
    path: '/',
    handler: (request, h) => {
      return h.response({ joy: true }).code(200)
    },
  })

  GroupRoutes(server)
  UserRoutes(server)
  SessionRoutes(server)
  SetupRoutes(server)
  PermissionRoutes(server)
  NameserverRoutes(server)
  ZoneRoutes(server)
  ZoneRecordRoutes(server)
  DelegationRoutes(server)
  LogRoutes(server)

  server.route({
    method: '*',
    path: '/{any*}',
    handler: function (request, h) {
      return h.response({ msg: '404 Error! Page Not Found!' }).code(404)
    },
  })

  server.events.on('request', (request, event, tags) => {
    if (tags.error && !isClientError(event.error)) {
      const err = event.error
      const details = err?.details?.map((d) => `${d.path.join('.')}: ${d.message}`).join(', ')
      console.error(
        `Request ${event.request} error: ${err ? err.message : 'unknown'}${details ? ` [${details}]` : ''} | path=${request.path} query=${JSON.stringify(request.query)} tags=${JSON.stringify(tags)}`,
      )
    }
  })

  server.ext('onPostStop', async () => {
    await User.disconnect()
    await Session.disconnect()
  })
}

// Refusals onPreResponse answers with a 4xx: the client's mistake, not ours.
const CLIENT_ERROR_CODES = new Set(['ACCESS_REFUSED', 'STORE_INVALID', 'STORE_CONFLICT'])

function isClientError(err) {
  if (CLIENT_ERROR_CODES.has(err?.code)) return true
  return Boolean(err?.isBoom && err.output.statusCode < 500)
}

async function init() {
  await setup()
  await server.initialize()
  return server
}

async function start() {
  await setup()
  // Fail fast on an unhandled rejection when running as the server. Not
  // installed by tests
  process.on('unhandledRejection', (err) => {
    console.error(err)
    process.exit(1)
  })
  /* c8 ignore next 3 */
  await server.start()
  console.log(`API running at: ${server.info.uri}`)
  return server
}

export { init, start }

/*
  server.route({
    method: 'POST', // GET PUT POST DELETE
    path: '/',
    handler: (request, h) => {
      // request.query
      // request.params
      // request.payload
      // console.log(request.payload)
      return 'Hello Login World!'
    },
    options: {
      auth: { mode: 'try' },
      // plugins: {
      //   cookie: {
      //     redirectTo: false,
      //   }
      // },
      // response: {},
      validate: {
        // headers: true,
        // query: true,
        params: validate.login,
        // payload: true,
        // state: true,
      },
    },
  }),
*/
