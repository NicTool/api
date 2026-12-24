import Joi from 'joi'
import validate from '@nictool/validate'

import { createAdmin, needed } from '../lib/setup.js'

function SetupRoutes(server) {
  server.route([
    {
      method: 'GET',
      path: '/setup',
      options: { auth: false, tags: ['api'] },
      handler: async () => ({ setup: { needed: await needed() } }),
    },
    {
      method: 'POST',
      path: '/setup',
      options: {
        auth: false,
        validate: {
          payload: Joi.object({
            username: validate.user.username.required(),
            email: validate.user.email.required(),
            password: validate.user.password.required(),
          }),
        },
        tags: ['api'],
      },
      handler: async (request, h) => h.response(await createAdmin(request.payload)).code(201),
    },
  ])
}

export { SetupRoutes }
