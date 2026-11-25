import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { adminRoutes } from './api.js'
import store from './store.js'
import Providers from '../providers/index.js'
import cookieMonitor, { isFmPriorityCookie } from './cookie-monitor.js'
import { validateCookie } from './cookie-validator.js'

vi.mock('./cookie-validator.js', () => ({ validateCookie: vi.fn() }))

const authHeaders = {
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
}

const createApp = () => {
    store.config = { openmusicAuthEnabled: false }
    vi.spyOn(store, 'validateApiToken').mockReturnValue({
        valid: true,
        tokenData: { createdBy: 'test-admin' },
    })
    const app = new Hono()
    app.use('*', async (context, next) => {
        await next()
        if (context.res.status >= 400) {
            await store.addApiLog({
                method: context.req.method,
                path: context.req.path,
                status: context.res.status,
                error: await context.res.clone().text(),
            })
        }
    })
    adminRoutes(app)
    return app
}

describe('后台接口稳定性', () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('FM 上游超时时明确返回 504 和超时错误码', async () => {
        const app = createApp()
        vi.spyOn(Providers.prototype, 'get').mockReturnValue({
            support_type: ['fm'],
            handle: vi.fn().mockRejectedValue(new Error('上游超时')),
        })
        vi.spyOn(store, 'addApiLog').mockResolvedValue()

        const response = await app.request('/admin/fm', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ platform: 'netease', cookie: 'MUSIC_U=test-cookie' }),
        })

        expect(response.status).toBe(504)
        expect(await response.json()).toMatchObject({ success: false, data: [], code: 'UPSTREAM_TIMEOUT' })
    })

    it('接口错误响应会写入接口日志', async () => {
        const app = createApp()
        vi.spyOn(store, 'addApiLog').mockResolvedValue()

        const response = await app.request('/admin/fm', {
            method: 'POST',
            headers: authHeaders,
            body: JSON.stringify({ platform: 'netease' }),
        })

        expect(response.status).toBe(400)
        expect(store.addApiLog).toHaveBeenCalledWith(expect.objectContaining({
            method: 'POST',
            path: '/admin/fm',
            status: 400,
            error: expect.stringContaining('漫游平台或登录凭证无效'),
        }))
    })

    it('FM 优先账号不触发 Cookie 失效和会员提醒', async () => {
        const fmCookie = {
            id: 'fm-priority',
            platform: 'netease',
            note: 'FM账号',
            isActive: true,
            isValid: true,
            fmPriority: true,
            userInfo: { canPlayVip: true },
        }
        vi.spyOn(store, 'getFmPriorityCookieId').mockReturnValue(fmCookie.id)
        vi.spyOn(store, 'updateCookie').mockResolvedValue()
        vi.spyOn(store, 'addMonitorLog').mockResolvedValue()
        vi.spyOn(cookieMonitor, 'sendWebhookNotification').mockResolvedValue()
        vi.mocked(validateCookie).mockResolvedValue({
            valid: false,
            error: 'Cookie 已过期',
            userInfo: { canPlayVip: false },
        })

        const invalid = vi.spyOn(cookieMonitor, 'handleCookieInvalid')
        const vipLost = vi.spyOn(cookieMonitor, 'handleVipLost')
        const vipUnavailable = vi.spyOn(cookieMonitor, 'handleVipUnavailable')
        await cookieMonitor.checkCookie(fmCookie)

        expect(isFmPriorityCookie(fmCookie, store.getFmPriorityCookieId.bind(store))).toBe(true)
        expect(invalid).not.toHaveBeenCalled()
        expect(vipLost).not.toHaveBeenCalled()
        expect(vipUnavailable).not.toHaveBeenCalled()
    })

    it('阻止普通用户通过 /admin/profile 提权以及访问 Cookie/日志接口', async () => {
        const app = new Hono()
        adminRoutes(app)
        const originalUsers = new Map(store.users)
        vi.spyOn(store, 'saveToFile').mockResolvedValue()
        vi.spyOn(store, 'addLog').mockResolvedValue()
        try {
            store.users.set('normal-user', {
                username: 'normal-user',
                password: store.hashPassword('old-pass-123'),
                role: 'user',
                token: 'user-session-token',
                tokenExpiresAt: Date.now() + 60_000,
            })
            const userHeaders = {
                'X-Auth-Username': 'normal-user',
                'X-Auth-Token': 'user-session-token',
                'Content-Type': 'application/json',
            }

            expect((await app.request('/admin/cookies', { headers: userHeaders })).status).toBe(403)
            expect((await app.request('/admin/logs', { headers: userHeaders })).status).toBe(403)

            const promoteRes = await app.request('/admin/profile', {
                method: 'PUT',
                headers: userHeaders,
                body: JSON.stringify({ role: 'admin', newUsername: 'normal-user-2' }),
            })
            expect(promoteRes.status).toBe(200)
            expect(store.users.get('normal-user-2')?.role).toBe('user')

            const noOldPassRes = await app.request('/admin/profile', {
                method: 'PUT',
                headers: { ...userHeaders, 'X-Auth-Username': 'normal-user-2' },
                body: JSON.stringify({ password: 'hacked-password' }),
            })
            expect(noOldPassRes.status).toBe(400)
        } finally {
            store.users.clear()
            originalUsers.forEach((user, key) => store.users.set(key, user))
        }
    })

    it('API Token 访问 /admin/check 与 /admin/password 不发生空指针异常', async () => {
        const app = createApp()
        const checkRes = await app.request('/admin/check', { headers: authHeaders })
        expect(checkRes.status).toBe(200)
        expect(await checkRes.json()).toMatchObject({ success: true, data: { username: 'test-admin', role: 'admin' } })

        const pwdRes = await app.request('/admin/password', {
            method: 'PUT',
            headers: authHeaders,
            body: JSON.stringify({ oldPassword: 'a', newPassword: 'b' }),
        })
        expect(pwdRes.status).toBe(400)
    })

    it('PUT /admin/cookies/:id 仅允许修改白名单字段，不可覆写敏感属性', async () => {
        const app = createApp()
        vi.spyOn(store, 'saveToFile').mockResolvedValue()
        vi.spyOn(store, 'addLog').mockResolvedValue()
        const cookieId = 'cookie-whitelist-test'
        store.cookies.set(cookieId, {
            id: cookieId,
            platform: 'netease',
            cookie: 'MUSIC_U=origin-cookie',
            note: '原备注',
            isActive: true,
            isValid: false,
            contributionToken: 'secret-revoke-token',
        })
        try {
            const response = await app.request(`/admin/cookies/${cookieId}`, {
                method: 'PUT',
                headers: authHeaders,
                body: JSON.stringify({
                    note: '新备注',
                    isActive: false,
                    id: 'tampered',
                    platform: 'tencent',
                    isValid: true,
                    contributionToken: 'tampered-token',
                }),
            })
            expect(response.status).toBe(200)
            const updated = store.getCookie(cookieId)
            expect(updated.note).toBe('新备注')
            expect(updated.isActive).toBe(false)
            expect(updated.id).toBe(cookieId)
            expect(updated.platform).toBe('netease')
            expect(updated.isValid).toBe(false)
            expect(updated.contributionToken).toBe('secret-revoke-token')
        } finally {
            store.cookies.delete(cookieId)
        }
    })

    it('旧密码哈希登录时自动升级为 scrypt，且同一天重复每日备份自动跳过', async () => {
        vi.spyOn(store, 'saveToFile').mockResolvedValue()
        vi.spyOn(store, 'addLog').mockResolvedValue()
        const username = 'legacy-rehash-user'
        store.users.set(username, {
            username,
            password: store.legacyHashPassword('my-secret-pass'),
            role: 'admin',
        })
        try {
            const login = await store.authenticateUser(username, 'my-secret-pass')
            expect(login.success).toBe(true)
            expect(login.data.token.length).toBeGreaterThanOrEqual(32)
            expect(store.users.get(username).password.startsWith('scrypt:v1:')).toBe(true)
            expect(store.validateToken(username, login.data.token)).toBe(true)

            store.users.get(username).tokenExpiresAt = Date.now() - 1000
            expect(store.validateToken(username, login.data.token)).toBe(false)
        } finally {
            store.users.delete(username)
        }

        const prevDate = store.lastBackupDate
        store.lastBackupDate = '2026-11-25'
        try {
            const skipped = await store.performDailyBackup({ date: '2026-11-25' })
            expect(skipped).toMatchObject({ success: false, skipped: true, reason: 'already_backed_up' })
        } finally {
            store.lastBackupDate = prevDate
        }
    })

    it('Webhook URL 拦截内网/元数据地址', () => {
        expect(store.isValidWebhookUrl('https://hooks.example.com/notify')).toBe(true)
        expect(store.isValidWebhookUrl('http://127.0.0.1:8080/hook')).toBe(false)
        expect(store.isValidWebhookUrl('http://169.254.169.254/latest/meta-data/')).toBe(false)
        expect(store.isValidWebhookUrl('http://10.0.0.1/hook')).toBe(false)
    })
})
