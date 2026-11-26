import { serve } from '@hono/node-server'

import app from './app.js'
import store from './src/admin/store.js'
import config from './src/config.js'

const server = serve({
    fetch: app.fetch,
    port: config.PORT
})

let shuttingDown = false
const handleShutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    const forceExitTimer = setTimeout(() => {
        process.exit(0)
    }, 5000)
    forceExitTimer.unref?.()
    Promise.resolve()
        .then(() => new Promise((resolve) => {
            if (typeof server?.close === 'function') {
                server.close(() => resolve())
            } else {
                resolve()
            }
        }))
        .catch(() => {})
        .then(() => store.flushPendingWrites())
        .catch(() => {})
        .finally(() => {
            clearTimeout(forceExitTimer)
            process.exit(0)
        })
}

process.on('SIGTERM', handleShutdown)
process.on('SIGINT', handleShutdown)
