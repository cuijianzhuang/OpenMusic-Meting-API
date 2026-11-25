import store from './store.js'
import { validateCookie } from './cookie-validator.js'
import { refreshTencentCookie, refreshTencentCookieByRefreshToken } from '../providers/tencent/refresh.js'
import { lookup as dnsLookup } from 'node:dns/promises'
import net from 'node:net'

const isPrivateIp = (ip) => {
    const addr = String(ip || '').trim().toLowerCase()
    if (!addr) return true
    if (addr.startsWith('169.254.') || addr.startsWith('::ffff:169.254.')) return true
    if (process.env.ALLOW_PRIVATE_WEBHOOK === '1') return false
    if (net.isIPv4(addr)) {
        const [a, b] = addr.split('.').map(Number)
        return a === 0 || a === 10 || a === 127
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 100 && b >= 64 && b <= 127)
            || a >= 224
    }
    if (net.isIPv6(addr)) {
        if (addr === '::1' || addr === '::') return true
        if (addr.startsWith('::ffff:')) return isPrivateIp(addr.slice(7))
        return /^(fc|fd|fe[89ab]|ff)/i.test(addr)
    }
    return true
}

const assertSafeWebhookUrl = async (rawUrl) => {
    if (!store.isValidWebhookUrl(rawUrl)) {
        throw new Error('Webhook 地址不受支持或指向内网/保留地址')
    }
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (net.isIP(host)) {
        if (isPrivateIp(host)) throw new Error('Webhook 目标 IP 不允许访问')
        return
    }
    const records = await dnsLookup(host, { all: true })
    if (!records.length || records.some(record => isPrivateIp(record.address))) {
        throw new Error('Webhook 域名解析到受限内网或保留地址')
    }
}

const applyTemplateValues = (node, replacements) => {
    if (typeof node === 'string') {
        return node.replace(/\{\{(\w+)\}\}/g, (match, key) => (
            replacements[key] !== undefined ? String(replacements[key]) : match
        ))
    }
    if (Array.isArray(node)) {
        return node.map(item => applyTemplateValues(item, replacements))
    }
    if (node && typeof node === 'object') {
        const result = {}
        for (const [key, value] of Object.entries(node)) {
            result[key] = applyTemplateValues(value, replacements)
        }
        return result
    }
    return node
}
const getPlatformName = (platform) => ({
    netease: '网易云音乐',
    tencent: 'QQ音乐',
    qishui: '汽水音乐',
    kugou: '酷狗音乐',
}[platform] || platform || '未知平台')

export const isFmPriorityCookie = (cookie, getPriorityId = store.getFmPriorityCookieId.bind(store)) =>
    Boolean(cookie?.fmPriority || getPriorityId(cookie?.platform) === cookie?.id)

class CookieMonitor {
    constructor() {
        this.timer = null
        this.isRunning = false
        this.isChecking = false
        this.lastCheckTime = null
        this.checkCount = 0
        this.errorCount = 0
    }

    start() {
        if (this.isRunning) {
            console.log('[CookieMonitor] 监测服务已在运行中')
            return
        }

        const config = store.getMonitorConfig()
        if (!config.enabled) {
            console.log('[CookieMonitor] 监测服务未启用')
            return
        }

        this.isRunning = true
        this.scheduleNextCheck()
        console.log(`[CookieMonitor] 监测服务已启动，间隔: ${config.interval}分钟`)
    }

    stop() {
        if (this.timer) {
            clearTimeout(this.timer)
            this.timer = null
        }
        this.isRunning = false
        console.log('[CookieMonitor] 监测服务已停止')
    }

    restart() {
        this.stop()
        this.start()
    }

    scheduleNextCheck() {
        if (!this.isRunning) return

        const config = store.getMonitorConfig()
        const intervalMs = config.interval * 60 * 1000

        this.timer = setTimeout(async () => {
            await this.performCheck()
            this.scheduleNextCheck()
        }, intervalMs)
    }

    async performCheck({ manual = false } = {}) {
        if (!manual && !this.isRunning) return { executed: false, reason: 'stopped' }
        if (this.isChecking) return { executed: false, reason: 'in_progress' }

        this.isChecking = true
        this.lastCheckTime = Date.now()
        this.checkCount++

        console.log(`[CookieMonitor] 开始第 ${this.checkCount} 次检查...`)

        try {
            const cookies = store.getCookies()
            const activeCookies = cookies.filter(c => c.isActive)

            for (const cookie of activeCookies) {
                await this.checkCookie(cookie)
            }

            await store.addMonitorLog({
                type: 'check_complete',
                totalChecked: activeCookies.length,
                checkCount: this.checkCount
            })

            console.log(`[CookieMonitor] 检查完成，共检查 ${activeCookies.length} 个Cookie`)
            return { executed: true, totalChecked: activeCookies.length }
        } catch (error) {
            this.errorCount++
            console.error('[CookieMonitor] 检查出错:', error.message)
            
            await store.addMonitorLog({
                type: 'check_error',
                error: error.message,
                checkCount: this.checkCount
            })
            return { executed: true, error: error.message }
        } finally {
            this.isChecking = false
        }
    }

    async checkCookie(cookie) {
        try {
            let result = await validateCookie(cookie.platform, cookie.cookie)
            
            const wasValid = cookie.isValid
            let nowValid = result.valid
            const wasCanPlayVip = cookie.userInfo?.canPlayVip
            let nowCanPlayVip = result.userInfo?.canPlayVip

            // QQ：失效或失去 VIP 播放能力时先尝试续期
            if (cookie.platform === 'tencent' && (!nowValid || (wasCanPlayVip === true && nowCanPlayVip === false))) {
                console.log(`[CookieMonitor] QQ Cookie 异常，尝试自动续期: ${cookie.note || cookie.id}`)
                const refreshResult = await this.refreshTencentCookie(cookie)
                if (refreshResult.success) {
                    const latest = store.getCookie(cookie.id) || cookie
                    result = await validateCookie(latest.platform, latest.cookie)
                    nowValid = result.valid
                    nowCanPlayVip = result.userInfo?.canPlayVip
                    await store.updateCookie(cookie.id, {
                        isValid: nowValid,
                        validatedAt: Date.now(),
                        userInfo: result.userInfo,
                        validationError: result.error
                    }, 'monitor', true, { trusted: true })
                    return { valid: nowValid, changed: wasValid !== nowValid, refreshed: true }
                }
            }

            const suppressNotifications = isFmPriorityCookie(cookie)
            if (!suppressNotifications && wasValid === true && nowValid === false) {
                await this.handleCookieInvalid(cookie, result.error)
            }

            if (!suppressNotifications && nowValid && nowCanPlayVip === false) {
                console.log(`[CookieMonitor] 检测到无法播放VIP: ${cookie.note || cookie.id}, wasCanPlayVip: ${wasCanPlayVip}, nowCanPlayVip: ${nowCanPlayVip}`)
                if (wasCanPlayVip === true) {
                    await this.handleVipLost(cookie)
                } else {
                    await this.handleVipUnavailable(cookie)
                }
            }

            await store.updateCookie(cookie.id, {
                isValid: nowValid,
                validatedAt: Date.now(),
                userInfo: result.userInfo,
                validationError: result.error
            }, 'monitor', true, { trusted: true })

            return { valid: nowValid, changed: wasValid !== nowValid }
        } catch (error) {
            console.error(`[CookieMonitor] 检查Cookie ${cookie.id} 出错:`, error.message)
            return { valid: false, error: error.message }
        }
    }

    async handleCookieInvalid(cookie, reason) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] Cookie失效: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'cookie_invalid',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: reason || '未知原因'
        })

        await this.sendWebhookNotification({
            event: 'cookie_invalid',
            title: `Cookie失效通知 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n失效时间: ${new Date().toLocaleString('zh-CN')}\n原因: ${reason || 'Cookie已失效'}\n\n请及时更新Cookie以确保服务正常`,
            priority: 5
        })
    }

    async handleVipLost(cookie) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] VIP播放能力丢失: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'vip_lost',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: 'VIP播放能力已丢失，仅能播放试听版本'
        })

        await this.sendWebhookNotification({
            event: 'vip_lost',
            title: `VIP播放能力丢失 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n发现时间: ${new Date().toLocaleString('zh-CN')}\n状态: Cookie有效但无法播放VIP音乐\n\n请检查VIP会员状态或更新Cookie`,
            priority: 4
        })
    }

    async handleVipUnavailable(cookie) {
        const platformName = getPlatformName(cookie.platform)
        
        console.log(`[CookieMonitor] Cookie无法播放VIP音乐: ${platformName} - ${cookie.note || cookie.id}`)

        await store.addMonitorLog({
            type: 'vip_unavailable',
            cookieId: cookie.id,
            platform: cookie.platform,
            platformName: platformName,
            note: cookie.note,
            reason: 'Cookie有效但无法播放VIP音乐'
        })

        await this.sendWebhookNotification({
            event: 'vip_unavailable',
            title: `无法播放VIP音乐 - ${platformName}`,
            message: `平台: ${platformName}\n备注: ${cookie.note || '无'}\n发现时间: ${new Date().toLocaleString('zh-CN')}\n状态: Cookie有效但无法播放VIP音乐\n\n请检查VIP会员状态或更新Cookie`,
            priority: 4
        })
    }

    async refreshTencentCookie(cookie) {
        try {
            // 优先完整 Cookie 续期（对齐 QQMusicApi refresh_credential，需 musickey + refresh_key 等）
            let refreshResult = await refreshTencentCookie(cookie.cookie)

            const cookieObj = this.parseCookieString(cookie.cookie)
            const refreshToken = cookieObj.psrf_qqrefresh_token || cookieObj.refresh_token || cookie.refreshToken
            const uin = cookieObj.uin || cookieObj.wxuin || cookieObj.qqmusic_uin || ''

            // 完整 Cookie 失败时，用解析出的字段再试一次（补全 refreshToken / uin 兜底）
            if (!refreshResult?.success && refreshToken && uin) {
                const fallback = await refreshTencentCookieByRefreshToken(refreshToken, uin, {
                    musickey: cookieObj.qqmusic_key || cookieObj.qm_keyst || '',
                    refresh_key: cookieObj.refresh_key || '',
                    access_token: cookieObj.psrf_qqaccess_token || '',
                    openid: cookieObj.psrf_qqopenid || '',
                    tmeLoginType: cookieObj.tmeLoginType || cookieObj.login_type || '',
                    unionid: cookieObj.unionid || '',
                    str_musicid: cookieObj.str_musicid || '',
                    psrf_access_token_expiresAt: cookieObj.psrf_access_token_expiresAt || '',
                    psrf_qqdevice: cookieObj.psrf_qqdevice || '',
                })
                if (fallback?.success) refreshResult = fallback
            }

            if (refreshResult.success) {
                const mergedCookie = this.mergeCookieString(cookie.cookie, refreshResult.cookie)

                const updateData = {
                    cookie: mergedCookie,
                    validatedAt: Date.now()
                }

                if (refreshResult.refreshToken) {
                    updateData.refreshToken = refreshResult.refreshToken
                } else if (refreshToken) {
                    updateData.refreshToken = refreshToken
                }

                await store.updateCookie(cookie.id, updateData, 'monitor', true, { trusted: true })

                await store.addMonitorLog({
                    type: 'cookie_refreshed',
                    cookieId: cookie.id,
                    platform: 'tencent',
                    platformName: 'QQ音乐',
                    note: cookie.note,
                    result: 'Cookie自动刷新成功'
                })

                await this.sendWebhookNotification({
                    event: 'cookie_refreshed',
                    title: 'Cookie自动刷新成功 - QQ音乐',
                    message: `平台: QQ音乐\n备注: ${cookie.note || '无'}\n刷新时间: ${new Date().toLocaleString('zh-CN')}\n状态: Cookie已自动续期\n\n无需手动操作`,
                    priority: 3
                })

                return { success: true }
            }

            console.error(`[CookieMonitor] QQ Cookie续期失败: ${refreshResult.error}`)
            return { success: false, error: refreshResult.error }
        } catch (e) {
            console.error(`[CookieMonitor] 刷新QQ音乐Cookie出错:`, e.message)
            return { success: false, error: e.message }
        }
    }

    mergeCookieString(originalCookie, newCookie) {
        const original = this.parseCookieString(originalCookie)
        const updated = this.parseCookieString(newCookie)
        const merged = { ...original, ...updated }
        return Object.entries(merged)
            .filter(([, value]) => value)
            .map(([key, value]) => `${key}=${value}`)
            .join('; ')
    }

    parseCookieString(cookieString) {
        if (!cookieString) return {}
        const cookies = {}
        cookieString.split(';').forEach((item) => {
            const idx = item.indexOf('=')
            if (idx === -1) return
            const key = item.slice(0, idx).trim()
            const value = item.slice(idx + 1).trim()
            if (key && value) cookies[key] = value
        })
        return cookies
    }

    async sendWebhookNotification(data, { allowDisabled = false } = {}) {
        const webhookConfig = store.getWebhookConfig()
        
        if ((!allowDisabled && !webhookConfig.enabled) || !webhookConfig.url) {
            console.log('[CookieMonitor] Webhook未配置或未启用，跳过通知')
            return { sent: false, reason: 'webhook_not_configured', error: 'Webhook未配置或未启用' }
        }

        const defaultBody = {
            message: data.message || '',
            title: data.title || 'Cookie监测通知',
            priority: data.priority || 5
        }

        let body
        if (webhookConfig.bodyTemplate) {
            try {
                const template = JSON.parse(webhookConfig.bodyTemplate)
                const replacements = {
                    title: data.title || '',
                    message: data.message || '',
                    priority: String(data.priority || 5),
                    event: data.event || '',
                    time: new Date().toLocaleString('zh-CN')
                }
                body = applyTemplateValues(template, replacements)
            } catch {
                body = defaultBody
            }
        } else {
            body = defaultBody
        }

        const headers = {
            'Content-Type': webhookConfig.contentType || 'application/json',
            ...webhookConfig.headers
        }

        let bodyStr
        if (headers['Content-Type'] === 'application/x-www-form-urlencoded') {
            const params = new URLSearchParams()
            for (const [key, value] of Object.entries(body)) {
                params.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
            }
            bodyStr = params.toString()
        } else {
            bodyStr = JSON.stringify(body)
        }

        try {
            await assertSafeWebhookUrl(webhookConfig.url)
            const response = await fetch(webhookConfig.url, {
                method: 'POST',
                headers: headers,
                body: bodyStr,
                redirect: 'manual',
                signal: AbortSignal.timeout(10_000),
            })

            const success = response.ok
            await response.body?.cancel?.().catch(() => {})

            await store.addMonitorLog({
                type: 'webhook_sent',
                success: success,
                url: webhookConfig.url,
                statusCode: response.status,
                eventData: body
            })

            if (success) {
                console.log('[CookieMonitor] Webhook通知发送成功')
            } else {
                console.error(`[CookieMonitor] Webhook通知发送失败: ${response.status}`)
            }

            return { sent: success, statusCode: response.status }
        } catch (error) {
            console.error('[CookieMonitor] Webhook发送错误:', error.message)
            
            await store.addMonitorLog({
                type: 'webhook_error',
                error: error.message,
                url: webhookConfig.url
            })

            return { sent: false, error: error.message }
        }
    }

    async testWebhook() {
        const webhookConfig = store.getWebhookConfig()
        
        if (!webhookConfig.url) {
            return { sent: false, success: false, error: 'Webhook URL未配置' }
        }

        const testData = {
            title: 'Webhook测试通知',
            message: `这是一条测试消息\n发送时间: ${new Date().toLocaleString('zh-CN')}\n\n如果您收到此消息，说明Webhook配置正确`,
            priority: 5
        }

        return await this.sendWebhookNotification(testData, { allowDisabled: true })
    }

    getStatus() {
        const config = store.getMonitorConfig()
        const webhookConfig = store.getWebhookConfig()
        
        return {
            isRunning: this.isRunning,
            enabled: config.enabled,
            interval: config.interval,
            lastCheckTime: this.lastCheckTime,
            checkCount: this.checkCount,
            errorCount: this.errorCount,
            webhookEnabled: webhookConfig.enabled,
            webhookConfigured: !!webhookConfig.url
        }
    }

    async checkNow() {
        if (this.isChecking) {
            return { success: false, error: '正在执行检查，请稍后再试' }
        }

        const result = await this.performCheck({ manual: true })
        if (result?.error) {
            return { success: false, error: result.error }
        }
        return { success: true }
    }
}

const cookieMonitor = new CookieMonitor()

export default cookieMonitor
