// @vitest-environment node
import { Hono } from 'hono'
import { expect, it } from 'vitest'
import type { AppBindings } from '../src/worker/env'
import { errorResponse } from '../src/worker/lib/errors'
import { transferRoutes } from '../src/worker/routes/transfer'

/** 登录保护必须覆盖 `/export` 子路径，否则 handler 拿到的 userId 是 undefined。 */
it('rejects unauthenticated export subpaths with 401', async () => {
  const app = new Hono<AppBindings>()
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api', transferRoutes)
  const env = { DB: {} } as AppBindings['Bindings']

  for (const path of [
    '/api/export',
    '/api/export/plan',
    '/api/export/note/01j00000000000000000000000',
    '/api/export/attachment/01j00000000000000000000000',
  ]) {
    const response = await app.request(path, {}, env)
    expect({ path, status: response.status }).toEqual({ path, status: 401 })
  }
})

/** `use('*')` 挂载在 `/api` 下会抢走未知路径的 404，所以中间件只能限定在 `/export/*`。 */
it('leaves other /api paths unmatched', async () => {
  const app = new Hono<AppBindings>()
  app.onError((err, c) => errorResponse(c, err))
  app.route('/api', transferRoutes)
  app.all('/api/*', (c) => c.text('not found', 404))

  const response = await app.request('/api/unknown', {}, { DB: {} } as AppBindings['Bindings'])
  expect(response.status).toBe(404)
})
