import { get_runtime } from '../util.js'
import { validateCookie as validateCookieOnline } from './cookie-validator.js'
import config from '../config.js'
import { getQualityRequirement, isValidQuality } from '../quality.js'

const runtime = get_runtime()

const isServerRuntime = ['node', 'deno', 'bun'].includes(runtime)

let fs, path, nodeCrypto

if (isServerRuntime && runtime === 'node') {
    fs = await import('fs')
    path = await import('path')
    nodeCrypto = await import('crypto')
}

const DATA_DIR = globalThis?.process?.env?.DATA_DIR || './data'
const COOKIES_FILE = 'cookies.json'
const USERS_FILE = 'users.json'
const LOGS_FILE = 'logs.json'
const SECURITY_FILE = 'security.json'
const CONFIG_FILE = 'config.json'
const MONITOR_LOGS_FILE = 'monitor_logs.json'
const API_LOGS_FILE = 'api_logs.json'
const API_TOKENS_FILE = 'api_tokens.json'
const COOKIE_KEY_FILE = 'cookie-encryption.key'
const BACKUP_DIR_NAME = 'backups'
const BACKUP_EXCLUDED_NAMES = new Set([
    BACKUP_DIR_NAME,
    'qishui-audio-cache',
])
const COOKIE_ENCRYPTION_PREFIX = 'enc:v1:'
const API_LOG_DEDUPE_WINDOW_MS = 10 * 1000
const API_LOG_CATEGORIES = {
    URL_EMPTY_RESULT: 'url_failover',
    URL_ACCOUNT_FAILED: 'url_failover',
    URL_FAILOVER_FAILED: 'url_failover',
    URL_VERIFICATION_REQUIRED: 'verification',
    MUSIC_URL_UNAVAILABLE: 'url_failure',
    MUSIC_VERIFICATION_REQUIRED: 'verification',
    UPSTREAM_TIMEOUT: 'upstream',
    UPSTREAM_REQUEST_FAILED: 'upstream',
    MUSIC_ACCOUNT_INVALID: 'account',
    MUSIC_ACCOUNT_UNAVAILABLE: 'account',
}

const getApiLogCategory = (code, status) => API_LOG_CATEGORIES[code]
    || (Number(status) >= 500 ? 'upstream' : 'request')

const MAX_LOGIN_ATTEMPTS = 5
const LOCKOUT_DURATION = 15 * 60 * 1000
const TENCENT_SLIDER_COOLDOWN = 60 * 60 * 1000
const SESSION_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PASSWORD_HASH_PREFIX = 'scrypt:v1:'
const MAX_LOGS_IN_MEMORY = 1000
const MAX_MONITOR_LOGS_IN_MEMORY = 500
const MAX_API_LOGS_IN_MEMORY = 1000
const MAX_SECURITY_ENTRIES = 2000
const DEFERRED_SAVE_DELAY_MS = 2000
const STATS_SAVE_DELAY_MS = 30 * 1000
const ALL_STORE_MODULES = ['cookies', 'users', 'logs', 'security', 'config', 'monitorLogs', 'apiLogs', 'apiTokens']
const BACKUP_DATE_DIR_RE = /^\d{4}-\d{2}-\d{2}$/
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const ALLOWED_PUBLIC_COOKIE_FIELDS = new Set(['cookie', 'note', 'isActive'])
const ALLOWED_INTERNAL_COOKIE_FIELDS = new Set([
    'cookie', 'note', 'isActive', 'isValid', 'validatedAt', 'userInfo', 'validationError',
    'refreshToken', 'urlErrorCount', 'lastFailedSongmid', 'tencentVerificationSongmid',
    'tencentCooldownUntil', 'tencentSliderCount', 'fmErrorCount', 'fmCooldownUntil',
    'fmSuccessCount', 'requestSuccessCount', 'source', 'contributionKey', 'providerName', 'contributionToken',
])

const safeEqualString = (left, right) => {
    if (typeof left !== 'string' || typeof right !== 'string') return false
    const leftBuf = Buffer.from(left, 'utf8')
    const rightBuf = Buffer.from(right, 'utf8')
    if (leftBuf.length !== rightBuf.length) return false
    if (nodeCrypto?.timingSafeEqual) return nodeCrypto.timingSafeEqual(leftBuf, rightBuf)
    return left === right
}

const isPrivateOrMetadataHost = (hostname) => {
    const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || host === 'metadata.goog') return true
    if (/^169\.254\./.test(host)) return true
    if (globalThis?.process?.env?.ALLOW_PRIVATE_WEBHOOK === '1') return false
    if (/^(127\.|10\.|0\.)/.test(host)) return true
    if (/^192\.168\./.test(host)) return true
    const match172 = /^172\.(\d{1,3})\./.exec(host)
    if (match172 && Number(match172[1]) >= 16 && Number(match172[1]) <= 31) return true
    const match100 = /^100\.(\d{1,3})\./.exec(host)
    if (match100 && Number(match100[1]) >= 64 && Number(match100[1]) <= 127) return true
    if (host === '::1' || host === '::' || /^(fc|fd|fe[89ab])/i.test(host) || host.startsWith('::ffff:127.') || host.startsWith('::ffff:10.') || host.startsWith('::ffff:192.168.') || host.startsWith('::ffff:169.254.')) return true
    return false
}

const isCookieAvailable = (cookie) => cookie.isActive !== false && cookie.isValid !== false
    && !(cookie.platform === 'tencent' && Number(cookie.tencentCooldownUntil) > Date.now())
const isFmCookieAvailable = (cookie) => isCookieAvailable(cookie)
    && Number(cookie.fmCooldownUntil || 0) <= Date.now()

const isContributionCookie = (cookie) => cookie?.source === 'contribution'
    || Boolean(cookie?.contributionKey)
    || String(cookie?.note || '').startsWith('contribution:')

const cookieHasSvip = (cookie) => Boolean(
    cookie?.userInfo?.isSvip
    || cookie?.userInfo?.canPlaySvip
    || (Number(cookie?.userInfo?.svipType) || 0) > 0,
)

const cookieHasMembership = (cookie) => Boolean(
    cookieHasSvip(cookie)
    || cookie?.userInfo?.isVip
    || cookie?.userInfo?.canPlayVip,
)

const COOKIE_PLATFORM_ORDER = {
    netease: 0,
    tencent: 1,
    kugou: 2,
    qishui: 3,
}

export const rankActiveCookie = (cookie) => {
    // Shared SVIP outranks every global/base account. Otherwise the base
    // Meting account outranks contributed VIP/free accounts.
    if (cookieHasSvip(cookie)) return 300
    if (!isContributionCookie(cookie)) return 200
    return 100
}

export const selectActiveCookie = (cookies) => [...cookies]
    .sort((a, b) => {
        const rank = rankActiveCookie(b) - rankActiveCookie(a)
        if (rank) return rank
        return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0)
    })[0] || null

export const selectRandomCookie = (cookies) => {
    const available = [...cookies]
    return available.length ? available[Math.floor(Math.random() * available.length)] : null
}

export const selectFmCookie = (cookies) => {
    const priorityCookie = cookies.find(cookie => cookie.fmPriority)
    return priorityCookie || selectActiveCookie(cookies)
}

const cookieCanPlayRequirement = (cookie, requirement) => {
    if (!cookie?.userInfo || requirement === '免费') return true
    const info = cookie.userInfo
    const canSvip = Boolean(
        info.canPlaySvip || info.isSvip || (Number(info.svipType) || 0) > 0
        || String(info.vipStage || info.vip_stage || '').toLowerCase() === 'svip',
    )
    if (requirement === 'SVIP') return canSvip
    return canSvip || Boolean(info.canPlayVip || info.isVip)
}

export const selectCookieForQuality = (cookies, quality, platform, preferFm = false) => {
    // 所有播放链接请求仅使用已确认具备会员权益的账号，非会员仍可获取漫游列表
    const available = [...cookies].filter(cookie => isCookieAvailable(cookie)
        && cookie.userInfo && cookieCanPlayRequirement(cookie, 'VIP'))
    if (!available.length) return null
    const requirement = getQualityRequirement(quality, platform)
    const fmCookie = preferFm ? selectFmCookie(available) : null
    if (fmCookie && cookieCanPlayRequirement(fmCookie, requirement)) return fmCookie
    const eligible = available.filter(cookie => cookieCanPlayRequirement(cookie, requirement))
    return selectRandomCookie(eligible)
}

export const selectRequestCookie = (explicitCookie, storedCookie) =>
    String(explicitCookie || '').trim() || storedCookie?.cookie || ''

export const formatBackupDate = (value = new Date()) => {
    const date = value instanceof Date ? value : new Date(value)
    const year = date.getFullYear()
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

const generateSecret = () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    let secret = ''
    const bytes = nodeCrypto.randomBytes(20)
    for (let i = 0; i < 16; i++) {
        secret += chars[bytes[i] % chars.length]
    }
    return secret
}

const generateTOTP = (secret) => {
    const key = base32Decode(secret)
    const counter = Math.floor(Date.now() / 1000 / 30)
    const counterBytes = Buffer.alloc(8)
    counterBytes.writeUInt32BE(0, 0)
    counterBytes.writeUInt32BE(counter, 4)
    const hmac = nodeCrypto.createHmac('sha1', key).update(counterBytes).digest()
    const offset = hmac[hmac.length - 1] & 0x0f
    const binary = ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff)
    const otp = binary % 1000000
    return otp.toString().padStart(6, '0')
}

const generateTOTPForCounter = (secret, counter) => {
    const key = base32Decode(secret)
    const counterBytes = Buffer.alloc(8)
    counterBytes.writeUInt32BE(0, 0)
    counterBytes.writeUInt32BE(counter, 4)
    const hmac = nodeCrypto.createHmac('sha1', key).update(counterBytes).digest()
    const offset = hmac[hmac.length - 1] & 0x0f
    const binary = ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff)
    const otp = binary % 1000000
    return otp.toString().padStart(6, '0')
}

const base32Decode = (str) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    str = str.replace(/=+$/, '')
    const bytes = []
    let buffer = 0, bitsLeft = 0
    for (let i = 0; i < str.length; i++) {
        const val = alphabet.indexOf(str[i].toUpperCase())
        if (val === -1) continue
        buffer = (buffer << 5) | val
        bitsLeft += 5
        if (bitsLeft >= 8) {
            bitsLeft -= 8
            bytes.push((buffer >> bitsLeft) & 0xff)
        }
    }
    return Buffer.from(bytes)
}

class DataStore {
    constructor() {
        this.cookies = new Map()
        this.users = new Map()
        this.logs = []
        this.loginAttempts = new Map()
        this.lockedAccounts = new Map()
        this.config = {}
        this.monitorLogs = []
        this.apiLogs = []
        this.apiLogDedupeIndex = new Map()
        this.apiTokens = new Map()
        this.cookieEncryptionKey = null
        this.dataDir = DATA_DIR
        this.backupTimer = null
        this.lastBackupDate = null
        this.isBackingUp = false
        this.dirtyModules = new Set()
        this.flushTimer = null
        this.flushDueAt = 0
        this.flushPromise = null
        this.usersLoadFailed = false
        this.corruptedModules = new Set()
        this.exitHooksRegistered = false
        this.initialized = false
    }

    getDataDir() {
        return this.dataDir || globalThis?.process?.env?.DATA_DIR || DATA_DIR
    }

    getBackupDir() {
        return path.join(this.getDataDir(), BACKUP_DIR_NAME)
    }

    async init() {
        if (this.initialized) return
        
        if (isServerRuntime && runtime === 'node') {
            try {
                const dataDir = this.getDataDir()
                if (!fs.existsSync(dataDir)) {
                    fs.mkdirSync(dataDir, { recursive: true })
                }
                this.initCookieEncryptionKey()
                await this.loadFromFile()
                this.registerExitHooks()
            } catch (e) {
                console.log('DataStore init:', e.message)
            }
        }
        
        if (this.users.size === 0 && !this.usersLoadFailed) {
            const username = String(config.ADMIN_USERNAME || 'admin').trim() || 'admin'
            const password = String(config.ADMIN_PASSWORD || 'admin123')
            this.users.set(username, {
                username,
                password: this.hashPassword(password),
                role: 'admin',
                createdAt: Date.now()
            })
            await this.saveToFile(['users'])
        }

        if (isServerRuntime && runtime === 'node') {
            this.syncBackupSchedule()
            if (this.isBackupEnabled()) {
                const todayKey = formatBackupDate()
                const todayDir = path.join(this.getBackupDir(), todayKey)
                if (this.corruptedModules.size > 0) {
                    console.warn('[DataStore] 检测到损坏数据模块，跳过启动备份以保护现有备份:', [...this.corruptedModules].join(','))
                } else if (this.isBackupDirValid(todayDir)) {
                    this.lastBackupDate = todayKey
                } else {
                    await this.performDailyBackup()
                }
            }
        }
        
        this.initialized = true
    }

    legacyHashPassword(password) {
        let hash = 0
        const text = String(password || '')
        for (let i = 0; i < text.length; i++) {
            const char = text.charCodeAt(i)
            hash = ((hash << 5) - hash) + char
            hash = hash & hash
        }
        return hash.toString(16)
    }

    hashPassword(password) {
        const text = String(password || '')
        if (runtime === 'node' && nodeCrypto?.scryptSync) {
            const salt = nodeCrypto.randomBytes(16).toString('hex')
            const derived = nodeCrypto.scryptSync(text, salt, 32).toString('hex')
            return `${PASSWORD_HASH_PREFIX}${salt}:${derived}`
        }
        return this.legacyHashPassword(text)
    }

    verifyPassword(password, storedHash) {
        const stored = String(storedHash || '')
        if (!stored) return { valid: false, needsRehash: false }
        if (stored.startsWith(PASSWORD_HASH_PREFIX)) {
            const parts = stored.slice(PASSWORD_HASH_PREFIX.length).split(':')
            if (parts.length !== 2 || !nodeCrypto?.scryptSync) return { valid: false, needsRehash: false }
            const [salt, expectedHex] = parts
            try {
                const actual = nodeCrypto.scryptSync(String(password || ''), salt, 32)
                const expected = Buffer.from(expectedHex, 'hex')
                if (actual.length !== expected.length) return { valid: false, needsRehash: false }
                return { valid: nodeCrypto.timingSafeEqual(actual, expected), needsRehash: false }
            } catch {
                return { valid: false, needsRehash: false }
            }
        }
        const valid = safeEqualString(stored, this.legacyHashPassword(password))
        return { valid, needsRehash: valid }
    }

    generateSessionToken() {
        if (runtime === 'node' && nodeCrypto?.randomBytes) {
            return nodeCrypto.randomBytes(32).toString('base64url')
        }
        return this.generateId()
    }

    registerExitHooks() {
        if (this.exitHooksRegistered || runtime !== 'node' || !globalThis?.process?.on) return
        this.exitHooksRegistered = true
        const flushSyncOnExit = () => {
            if (this.flushTimer) {
                clearTimeout(this.flushTimer)
                this.flushTimer = null
                this.flushDueAt = 0
            }
            if (this.dirtyModules.size > 0) {
                const modules = [...this.dirtyModules]
                this.dirtyModules.clear()
                this.writeModulesSync(modules)
            }
        }
        globalThis.process.on('beforeExit', flushSyncOnExit)
        globalThis.process.on('exit', flushSyncOnExit)
    }

    parseCookieEncryptionKey(value) {
        const raw = String(value || '').trim()
        if (!raw) return null
        if (/^[a-f\d]{64}$/i.test(raw)) return Buffer.from(raw, 'hex')
        try {
            const decoded = Buffer.from(raw, 'base64')
            return decoded.length === 32 ? decoded : null
        } catch {
            return null
        }
    }

    initCookieEncryptionKey() {
        if (runtime !== 'node' || this.cookieEncryptionKey) return
        const configured = globalThis?.process?.env?.METING_COOKIE_ENCRYPTION_KEY
        if (configured) {
            const key = this.parseCookieEncryptionKey(configured)
            if (!key) throw new Error('METING_COOKIE_ENCRYPTION_KEY 必须是 32 字节 base64 或 64 位 hex')
            this.cookieEncryptionKey = key
            return
        }

        const keyPath = globalThis?.process?.env?.METING_COOKIE_KEY_FILE
            || path.join(this.getDataDir(), COOKIE_KEY_FILE)
        if (fs.existsSync(keyPath)) {
            const key = this.parseCookieEncryptionKey(fs.readFileSync(keyPath, 'utf-8'))
            if (key) {
                this.cookieEncryptionKey = key
                return
            }
            for (const backup of this.listBackupDirs()) {
                const backupKeyPath = path.join(backup.dirPath, COOKIE_KEY_FILE)
                if (!fs.existsSync(backupKeyPath)) continue
                const backupRaw = fs.readFileSync(backupKeyPath, 'utf-8')
                const backupKey = this.parseCookieEncryptionKey(backupRaw)
                if (!backupKey) continue
                this.quarantineCorruptFile(keyPath, 0o600)
                this.writeFileAtomicSync(keyPath, backupRaw, 0o600)
                console.warn(`[DataStore] ${COOKIE_KEY_FILE} 损坏或为空，已自动从备份 ${backup.name} 恢复`)
                this.cookieEncryptionKey = backupKey
                return
            }
            throw new Error(`Cookie 加密密钥文件无效: ${keyPath}`)
        }

        const key = nodeCrypto.randomBytes(32)
        const keyDir = path.dirname(keyPath)
        if (!fs.existsSync(keyDir)) fs.mkdirSync(keyDir, { recursive: true })
        let keyFd = null
        try {
            keyFd = fs.openSync(keyPath, 'wx', 0o600)
            fs.writeFileSync(keyFd, key.toString('base64'), 'utf8')
            fs.fsyncSync(keyFd)
        } finally {
            if (keyFd !== null) {
                try { fs.closeSync(keyFd) } catch {}
            }
        }
        try { fs.chmodSync(keyPath, 0o600) } catch {}
        this.syncDirectorySync(keyDir)
        this.cookieEncryptionKey = key
        console.log(`Cookie encryption: 已自动生成密钥 ${keyPath}`)
    }

    encryptCookieValue(value, id, platform) {
        if (!value) return ''
        if (!this.cookieEncryptionKey) throw new Error('Cookie 加密密钥未初始化')
        if (String(value).startsWith(COOKIE_ENCRYPTION_PREFIX)) return String(value)
        const iv = nodeCrypto.randomBytes(12)
        const cipher = nodeCrypto.createCipheriv('aes-256-gcm', this.cookieEncryptionKey, iv)
        cipher.setAAD(Buffer.from(`${id}:${platform}`))
        const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
        const tag = cipher.getAuthTag()
        return `${COOKIE_ENCRYPTION_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
    }

    decryptCookieValue(value, id, platform) {
        const raw = String(value || '')
        if (!raw.startsWith(COOKIE_ENCRYPTION_PREFIX)) return { value: raw, legacy: Boolean(raw) }
        if (!this.cookieEncryptionKey) throw new Error('Cookie 加密密钥未初始化')
        const parts = raw.slice(COOKIE_ENCRYPTION_PREFIX.length).split(':')
        if (parts.length !== 3) throw new Error(`Cookie 密文格式无效: ${id}`)
        try {
            const decipher = nodeCrypto.createDecipheriv(
                'aes-256-gcm',
                this.cookieEncryptionKey,
                Buffer.from(parts[0], 'base64'),
            )
            decipher.setAAD(Buffer.from(`${id}:${platform}`))
            decipher.setAuthTag(Buffer.from(parts[1], 'base64'))
            const decrypted = Buffer.concat([
                decipher.update(Buffer.from(parts[2], 'base64')),
                decipher.final(),
            ])
            return { value: decrypted.toString('utf8'), legacy: false }
        } catch {
            throw new Error(`Cookie 无法解密，请检查加密密钥是否被更换（记录 ${id}）`)
        }
    }

    saveCookiesFile() {
        if (runtime !== 'node') return
        const encrypted = {}
        for (const [id, cookie] of this.cookies) {
            encrypted[id] = {
                ...cookie,
                cookie: this.encryptCookieValue(cookie.cookie, id, cookie.platform),
            }
        }
        const dataDir = this.getDataDir()
        const cookiesPath = path.join(dataDir, COOKIES_FILE)
        this.writeFileAtomicSync(cookiesPath, JSON.stringify(encrypted, null, 2), 0o600)
    }

    syncDirectorySync(dirPath) {
        if (runtime !== 'node') return
        let dirFd = null
        try {
            dirFd = fs.openSync(dirPath, 'r')
            fs.fsyncSync(dirFd)
        } catch {
        } finally {
            if (dirFd !== null) {
                try { fs.closeSync(dirFd) } catch {}
            }
        }
    }

    async syncDirectoryAsync(dirPath) {
        if (runtime !== 'node') return
        let dirHandle = null
        try {
            dirHandle = await fs.promises.open(dirPath, 'r')
            await dirHandle.sync()
        } catch {
        } finally {
            if (dirHandle) {
                await dirHandle.close().catch(() => {})
            }
        }
    }

    writeFileAtomicSync(targetPath, content, mode = 0o644) {
        if (runtime !== 'node') return
        const parentDir = path.dirname(targetPath)
        if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true })
        const suffix = nodeCrypto ? nodeCrypto.randomBytes(4).toString('hex') : String(Date.now())
        const temporaryPath = `${targetPath}.${process.pid}.${suffix}.tmp`
        let fileFd = null
        try {
            fileFd = fs.openSync(temporaryPath, 'w', mode)
            fs.writeFileSync(fileFd, content, 'utf8')
            fs.fsyncSync(fileFd)
            fs.closeSync(fileFd)
            fileFd = null
            fs.renameSync(temporaryPath, targetPath)
            if (mode === 0o600) {
                try { fs.chmodSync(targetPath, 0o600) } catch {}
            }
            this.syncDirectorySync(parentDir)
        } catch (err) {
            if (fileFd !== null) {
                try { fs.closeSync(fileFd) } catch {}
            }
            try { fs.unlinkSync(temporaryPath) } catch {}
            throw err
        }
    }

    async writeFileAtomicAsync(targetPath, content, mode = 0o644) {
        if (runtime !== 'node') return
        const parentDir = path.dirname(targetPath)
        await fs.promises.mkdir(parentDir, { recursive: true })
        const suffix = nodeCrypto ? nodeCrypto.randomBytes(4).toString('hex') : String(Date.now())
        const temporaryPath = `${targetPath}.${process.pid}.${suffix}.tmp`
        let fileHandle = null
        try {
            fileHandle = await fs.promises.open(temporaryPath, 'w', mode)
            await fileHandle.writeFile(content, 'utf8')
            await fileHandle.sync()
            await fileHandle.close()
            fileHandle = null
            await fs.promises.rename(temporaryPath, targetPath)
            if (mode === 0o600) {
                await fs.promises.chmod(targetPath, 0o600).catch(() => {})
            }
            await this.syncDirectoryAsync(parentDir)
        } catch (err) {
            if (fileHandle) {
                await fileHandle.close().catch(() => {})
            }
            await fs.promises.unlink(temporaryPath).catch(() => {})
            throw err
        }
    }

    listBackupDirs() {
        if (runtime !== 'node') return []
        const backupRoot = this.getBackupDir()
        if (!fs.existsSync(backupRoot)) return []
        try {
            return fs.readdirSync(backupRoot, { withFileTypes: true })
                .filter(entry => entry.isDirectory() && BACKUP_DATE_DIR_RE.test(entry.name))
                .sort((left, right) => right.name.localeCompare(left.name))
                .map(entry => ({
                    name: entry.name,
                    dirPath: path.join(backupRoot, entry.name),
                }))
        } catch {
            return []
        }
    }

    hasNonEmptyJsonObject(filePath) {
        const parsed = this.readJsonFileSafe(filePath, path.basename(filePath))
        return !parsed.error && isPlainObject(parsed.data) && Object.keys(parsed.data).length > 0
    }

    isBackupDirValid(dirPath) {
        if (!dirPath || !fs.existsSync(dirPath)) return false
        const cookiesRes = this.readJsonFileSafe(path.join(dirPath, COOKIES_FILE), COOKIES_FILE)
        const tokensRes = this.readJsonFileSafe(path.join(dirPath, API_TOKENS_FILE), API_TOKENS_FILE)
        return cookiesRes.exists && !cookiesRes.error && isPlainObject(cookiesRes.data)
            && tokensRes.exists && !tokensRes.error && isPlainObject(tokensRes.data)
    }

    quarantineCorruptFile(filePath, mode = 0o644) {
        if (runtime !== 'node' || !fs.existsSync(filePath)) return
        const corruptPath = `${filePath}.corrupt-${Date.now()}`
        try {
            fs.copyFileSync(filePath, corruptPath)
            if (mode === 0o600) {
                try { fs.chmodSync(corruptPath, 0o600) } catch {}
            }
        } catch {}
    }

    serializeModulePayload(moduleName) {
        switch (moduleName) {
            case 'cookies': {
                const encrypted = {}
                for (const [id, cookie] of this.cookies) {
                    encrypted[id] = {
                        ...cookie,
                        cookie: this.cookieEncryptionKey
                            ? this.encryptCookieValue(cookie.cookie, id, cookie.platform)
                            : String(cookie.cookie || ''),
                    }
                }
                return { file: COOKIES_FILE, content: JSON.stringify(encrypted, null, 2), mode: 0o600 }
            }
            case 'users':
                return { file: USERS_FILE, content: JSON.stringify(Object.fromEntries(this.users), null, 2), mode: 0o600 }
            case 'logs':
                return { file: LOGS_FILE, content: JSON.stringify(this.logs.slice(-MAX_LOGS_IN_MEMORY), null, 2), mode: 0o644 }
            case 'security':
                return {
                    file: SECURITY_FILE,
                    content: JSON.stringify({
                        loginAttempts: Object.fromEntries(this.loginAttempts),
                        lockedAccounts: Object.fromEntries(this.lockedAccounts),
                    }, null, 2),
                    mode: 0o600,
                }
            case 'config':
                return { file: CONFIG_FILE, content: JSON.stringify(this.config, null, 2), mode: 0o644 }
            case 'monitorLogs':
                return { file: MONITOR_LOGS_FILE, content: JSON.stringify(this.monitorLogs.slice(-MAX_MONITOR_LOGS_IN_MEMORY), null, 2), mode: 0o644 }
            case 'apiLogs':
                return { file: API_LOGS_FILE, content: JSON.stringify(this.apiLogs.slice(-MAX_API_LOGS_IN_MEMORY), null, 2), mode: 0o644 }
            case 'apiTokens':
                return { file: API_TOKENS_FILE, content: JSON.stringify(Object.fromEntries(this.apiTokens), null, 2), mode: 0o600 }
            default:
                return null
        }
    }

    writeModulesSync(modules) {
        if (runtime !== 'node') return
        const dataDir = this.getDataDir()
        if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true })
        for (const moduleName of modules) {
            const spec = this.serializeModulePayload(moduleName)
            if (!spec) continue
            const targetPath = path.join(dataDir, spec.file)
            try {
                this.writeFileAtomicSync(targetPath, spec.content, spec.mode)
            } catch (err) {
                console.error(`Save module ${moduleName} sync error:`, err.message)
            }
        }
    }

    async writeModulesAsync(modules) {
        if (runtime !== 'node' || !modules.length) return
        const dataDir = this.getDataDir()
        await fs.promises.mkdir(dataDir, { recursive: true })
        for (const moduleName of modules) {
            const spec = this.serializeModulePayload(moduleName)
            if (!spec) continue
            const targetPath = path.join(dataDir, spec.file)
            try {
                await this.writeFileAtomicAsync(targetPath, spec.content, spec.mode)
            } catch (err) {
                console.error(`Save module ${moduleName} error:`, err.message)
            }
        }
    }

    async flushPendingWrites() {
        if (runtime !== 'node') return
        if (this.flushTimer) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
            this.flushDueAt = 0
        }
        if (this.flushPromise) {
            await this.flushPromise
            if (this.dirtyModules.size === 0) return
        }
        const run = async () => {
            while (this.dirtyModules.size > 0) {
                const batch = [...this.dirtyModules]
                this.dirtyModules.clear()
                await this.writeModulesAsync(batch)
            }
        }
        this.flushPromise = run().finally(() => {
            this.flushPromise = null
        })
        await this.flushPromise
    }

    readJsonFileSafe(filePath, label) {
        if (!fs.existsSync(filePath)) return { exists: false, data: null, error: null }
        try {
            return { exists: true, data: JSON.parse(fs.readFileSync(filePath, 'utf-8')), error: null }
        } catch (e) {
            console.error(`Load ${label} error:`, e.message)
            return { exists: true, data: null, error: e }
        }
    }

    readJsonFileWithBackupFallback(fileName, moduleName, validator, options = {}) {
        const dataDir = this.getDataDir()
        const primaryPath = path.join(dataDir, fileName)
        const mode = options.mode || 0o644
        const primaryRes = this.readJsonFileSafe(primaryPath, fileName)
        if (!primaryRes.exists) {
            return { exists: false, data: null, error: null, recoveredFromBackup: false }
        }
        if (!primaryRes.error && validator(primaryRes.data)) {
            return { ...primaryRes, recoveredFromBackup: false }
        }

        this.quarantineCorruptFile(primaryPath, mode)
        for (const backup of this.listBackupDirs()) {
            const backupFilePath = path.join(backup.dirPath, fileName)
            const backupRes = this.readJsonFileSafe(backupFilePath, `${backup.name}/${fileName}`)
            if (!backupRes.exists || backupRes.error || !validator(backupRes.data)) continue
            try {
                const rawContent = fs.readFileSync(backupFilePath, 'utf-8')
                this.writeFileAtomicSync(primaryPath, rawContent, mode)
            } catch (err) {
                console.error(`Restore ${fileName} from backup ${backup.name} write error:`, err.message)
            }
            console.warn(`[DataStore] ${fileName} 损坏或为空，已自动从备份 ${backup.name} 恢复`)
            return {
                exists: true,
                data: backupRes.data,
                error: null,
                recoveredFromBackup: true,
                backupDate: backup.name,
            }
        }

        this.corruptedModules.add(moduleName)
        return {
            exists: true,
            data: null,
            error: primaryRes.error || new Error(`Invalid ${fileName} structure`),
            recoveredFromBackup: false,
        }
    }

    async loadFromFile() {
        if (runtime !== 'node') return
        this.corruptedModules.clear()
        this.usersLoadFailed = false

        try {
            const cookiesRes = this.readJsonFileWithBackupFallback(COOKIES_FILE, 'cookies', isPlainObject, { mode: 0o600 })
            if (cookiesRes.exists && isPlainObject(cookiesRes.data)) {
                this.cookies = new Map(Object.entries(cookiesRes.data))
                let migrated = false
                for (const [id, cookie] of this.cookies) {
                    const decrypted = this.decryptCookieValue(cookie?.cookie, id, cookie?.platform)
                    if (decrypted.legacy) migrated = true
                    cookie.cookie = decrypted.value
                    const legacyNote = String(cookie?.note || '')
                    if (!legacyNote.startsWith('contribution:')) continue
                    const contributionKey = legacyNote.slice('contribution:'.length)
                    const providerName = String(cookie.providerName || cookie.createdBy || '匿名用户').trim().slice(0, 40)
                    this.cookies.set(id, {
                        ...cookie,
                        note: `首页共享 · ${providerName}`,
                        source: 'contribution',
                        contributionKey,
                        providerName,
                    })
                    migrated = true
                }
                if (migrated) {
                    this.saveCookiesFile()
                }
            }
        } catch (e) {
            console.error('Load cookies error:', e.message)
            this.corruptedModules.add('cookies')
        }

        const usersRes = this.readJsonFileWithBackupFallback(USERS_FILE, 'users', isPlainObject, { mode: 0o600 })
        if (usersRes.error) {
            this.usersLoadFailed = true
        } else if (usersRes.exists && isPlainObject(usersRes.data)) {
            this.users = new Map(Object.entries(usersRes.data))
        }

        const logsRes = this.readJsonFileWithBackupFallback(LOGS_FILE, 'logs', Array.isArray)
        if (Array.isArray(logsRes.data)) {
            this.logs = logsRes.data.slice(-MAX_LOGS_IN_MEMORY)
        }

        const securityRes = this.readJsonFileWithBackupFallback(SECURITY_FILE, 'security', isPlainObject, { mode: 0o600 })
        if (isPlainObject(securityRes.data)) {
            this.loginAttempts = new Map(Object.entries(securityRes.data.loginAttempts || {}))
            this.lockedAccounts = new Map(Object.entries(securityRes.data.lockedAccounts || {}))
            this.pruneSecurityMaps()
        }

        const configRes = this.readJsonFileWithBackupFallback(CONFIG_FILE, 'config', isPlainObject)
        if (isPlainObject(configRes.data)) {
            this.config = configRes.data
        }

        const monitorLogsRes = this.readJsonFileWithBackupFallback(MONITOR_LOGS_FILE, 'monitorLogs', Array.isArray)
        if (Array.isArray(monitorLogsRes.data)) {
            this.monitorLogs = monitorLogsRes.data.slice(-MAX_MONITOR_LOGS_IN_MEMORY)
        }

        const apiLogsRes = this.readJsonFileWithBackupFallback(API_LOGS_FILE, 'apiLogs', Array.isArray)
        if (Array.isArray(apiLogsRes.data)) {
            this.apiLogs = apiLogsRes.data.slice(-MAX_API_LOGS_IN_MEMORY)
        }

        const apiTokensRes = this.readJsonFileWithBackupFallback(API_TOKENS_FILE, 'apiTokens', isPlainObject, { mode: 0o600 })
        if (isPlainObject(apiTokensRes.data)) {
            this.apiTokens = new Map(Object.entries(apiTokensRes.data))
        }
    }

    async saveToFile(modules = null, options = {}) {
        if (runtime !== 'node') return
        const targetModules = Array.isArray(modules) && modules.length > 0 ? modules : ALL_STORE_MODULES
        let addedAny = false
        for (const moduleName of targetModules) {
            if (this.corruptedModules.has(moduleName)) {
                if (options?.defer) continue
                this.corruptedModules.delete(moduleName)
            }
            this.dirtyModules.add(moduleName)
            addedAny = true
        }
        if (!addedAny) return

        try {
            if (options?.defer) {
                const delayMs = Math.max(200, Number(options.delayMs) || DEFERRED_SAVE_DELAY_MS)
                const targetDueAt = Date.now() + delayMs
                if (!this.flushTimer || (this.flushDueAt && targetDueAt < this.flushDueAt)) {
                    if (this.flushTimer) clearTimeout(this.flushTimer)
                    this.flushDueAt = targetDueAt
                    this.flushTimer = setTimeout(() => {
                        this.flushTimer = null
                        this.flushDueAt = 0
                        void this.flushPendingWrites()
                    }, delayMs)
                    this.flushTimer.unref?.()
                }
            } else {
                await this.flushPendingWrites()
            }

            const todayKey = formatBackupDate()
            if (this.initialized && this.isBackupEnabled() && !this.isBackingUp && this.lastBackupDate !== todayKey) {
                void this.performDailyBackup()
            }
        } catch (e) {
            console.error('Save data error:', e.message)
        }
    }

    writeDataSnapshotToDir(targetDir) {
        if (runtime !== 'node') return
        if (!fs.existsSync(targetDir)) {
            fs.mkdirSync(targetDir, { recursive: true })
        }

        const encryptedCookies = {}
        for (const [id, cookie] of this.cookies) {
            encryptedCookies[id] = {
                ...cookie,
                cookie: this.cookieEncryptionKey
                    ? this.encryptCookieValue(cookie.cookie, id, cookie.platform)
                    : String(cookie.cookie || ''),
            }
        }
        const cookiesBackupPath = path.join(targetDir, COOKIES_FILE)
        this.writeFileAtomicSync(cookiesBackupPath, JSON.stringify(encryptedCookies, null, 2), 0o600)
        this.writeFileAtomicSync(path.join(targetDir, USERS_FILE), JSON.stringify(Object.fromEntries(this.users), null, 2), 0o600)
        this.writeFileAtomicSync(path.join(targetDir, LOGS_FILE), JSON.stringify(this.logs.slice(-1000), null, 2), 0o644)
        this.writeFileAtomicSync(path.join(targetDir, SECURITY_FILE), JSON.stringify({
            loginAttempts: Object.fromEntries(this.loginAttempts),
            lockedAccounts: Object.fromEntries(this.lockedAccounts),
        }, null, 2), 0o600)
        this.writeFileAtomicSync(path.join(targetDir, CONFIG_FILE), JSON.stringify(this.config, null, 2), 0o644)
        this.writeFileAtomicSync(path.join(targetDir, MONITOR_LOGS_FILE), JSON.stringify(this.monitorLogs.slice(-500), null, 2), 0o644)
        this.writeFileAtomicSync(path.join(targetDir, API_LOGS_FILE), JSON.stringify(this.apiLogs.slice(-1000), null, 2), 0o644)
        this.writeFileAtomicSync(path.join(targetDir, API_TOKENS_FILE), JSON.stringify(Object.fromEntries(this.apiTokens), null, 2), 0o600)

        const dataDir = this.getDataDir()
        const keyPath = globalThis?.process?.env?.METING_COOKIE_KEY_FILE
            || path.join(dataDir, COOKIE_KEY_FILE)
        if (fs.existsSync(keyPath)) {
            const targetKeyPath = path.join(targetDir, COOKIE_KEY_FILE)
            this.writeFileAtomicSync(targetKeyPath, fs.readFileSync(keyPath, 'utf-8'), 0o600)
        }

        if (fs.existsSync(dataDir)) {
            const entries = fs.readdirSync(dataDir, { withFileTypes: true })
            for (const entry of entries) {
                if (BACKUP_EXCLUDED_NAMES.has(entry.name)) continue
                if (entry.name.endsWith('.tmp') || entry.name.endsWith('.log') || entry.name.includes('.corrupt-')) continue
                const destPath = path.join(targetDir, entry.name)
                if (fs.existsSync(destPath)) continue
                const srcPath = path.join(dataDir, entry.name)
                fs.cpSync(srcPath, destPath, { recursive: true })
            }
        }
    }

    cleanupPreviousBackups(currentDateKey) {
        if (runtime !== 'node') return []
        const backupRoot = this.getBackupDir()
        if (!fs.existsSync(backupRoot)) return []
        const removed = []
        const entries = fs.readdirSync(backupRoot, { withFileTypes: true })
        for (const entry of entries) {
            if (entry.name === currentDateKey) continue
            const fullPath = path.join(backupRoot, entry.name)
            fs.rmSync(fullPath, { recursive: true, force: true })
            removed.push(entry.name)
        }
        return removed
    }

    async performDailyBackup(options = {}) {
        if (runtime !== 'node') return { success: false, skipped: true }
        const { force = false, date = new Date() } = options
        if (!force && !this.isBackupEnabled()) {
            return { success: false, skipped: true, reason: 'disabled' }
        }
        if (this.isBackingUp) {
            return { success: false, skipped: true, reason: 'in_progress' }
        }

        const dateKey = typeof date === 'string' ? date : formatBackupDate(date)
        if (!force && this.lastBackupDate === dateKey) {
            return { success: false, skipped: true, reason: 'already_backed_up', date: dateKey }
        }
        if (!force && this.corruptedModules.size > 0) {
            console.warn('[DataStore] 存在损坏数据模块，拒绝覆盖每日备份:', [...this.corruptedModules].join(','))
            return { success: false, skipped: true, reason: 'corrupted_store', date: dateKey }
        }
        const backupRoot = this.getBackupDir()
        const targetDir = path.join(backupRoot, dateKey)
        if (!force) {
            const candidateDirs = [targetDir, ...this.listBackupDirs().map(item => item.dirPath)]
            for (const existingDir of candidateDirs) {
                if (!fs.existsSync(existingDir)) continue
                const existingHasCookies = this.hasNonEmptyJsonObject(path.join(existingDir, COOKIES_FILE))
                const existingHasTokens = this.hasNonEmptyJsonObject(path.join(existingDir, API_TOKENS_FILE))
                if ((existingHasCookies && this.cookies.size === 0) || (existingHasTokens && this.apiTokens.size === 0)) {
                    console.warn(`[DataStore] 检测到内存关键数据为空，拒绝覆盖有效备份 ${existingDir}`)
                    return { success: false, skipped: true, reason: 'refuse_empty_overwrite', date: dateKey }
                }
                break
            }
        }

        this.isBackingUp = true
        try {
            if (!fs.existsSync(backupRoot)) {
                fs.mkdirSync(backupRoot, { recursive: true })
            }
            this.writeDataSnapshotToDir(targetDir)
            const removed = this.cleanupPreviousBackups(dateKey)
            this.lastBackupDate = dateKey
            return {
                success: true,
                date: dateKey,
                backupPath: targetDir,
                removedPrevious: removed,
            }
        } catch (e) {
            console.error('Daily backup error:', e.message)
            return { success: false, error: e.message }
        } finally {
            this.isBackingUp = false
        }
    }

    stopBackupScheduler() {
        if (this.backupTimer) {
            clearTimeout(this.backupTimer)
            this.backupTimer = null
        }
    }

    scheduleNextDailyBackup(now = new Date()) {
        this.stopBackupScheduler()
        if (runtime !== 'node' || !this.isBackupEnabled()) return
        const current = now instanceof Date ? now : new Date(now)
        const nextMidnight = new Date(
            current.getFullYear(),
            current.getMonth(),
            current.getDate() + 1,
            0, 0, 5, 0,
        )
        const delayMs = Math.max(1000, nextMidnight.getTime() - current.getTime())
        this.backupTimer = setTimeout(async () => {
            await this.performDailyBackup()
            this.scheduleNextDailyBackup()
        }, delayMs)
        this.backupTimer.unref?.()
    }

    syncBackupSchedule() {
        if (this.isBackupEnabled()) {
            this.scheduleNextDailyBackup()
        } else {
            this.stopBackupScheduler()
        }
    }

    generateId() {
        return Date.now().toString(36) + Math.random().toString(36).substr(2, 9)
    }

    async addLog(action, details, username = 'system') {
        const log = {
            id: this.generateId(),
            action,
            details,
            username,
            timestamp: Date.now(),
            ip: ''
        }
        this.logs.push(log)
        if (this.logs.length > MAX_LOGS_IN_MEMORY) {
            this.logs.splice(0, this.logs.length - MAX_LOGS_IN_MEMORY)
        }
        
        if (this.logs.length % 10 === 0) {
            await this.saveToFile(['logs'], { defer: true })
        }
        
        return log
    }

    getLogs(limit = 100, offset = 0) {
        return this.logs
            .slice()
            .reverse()
            .slice(offset, offset + limit)
    }

    validateCookieFormat(platform, cookieData) {
        if (!platform || !['netease', 'tencent', 'qishui', 'kugou'].includes(platform)) {
            return { valid: false, error: '无效的平台类型' }
        }

        if (!cookieData || typeof cookieData !== 'string') {
            return { valid: false, error: 'Cookie数据不能为空' }
        }

        if (cookieData.length < 10) {
            return { valid: false, error: 'Cookie数据格式不正确' }
        }

        if (platform === 'netease') {
            if (!cookieData.includes('MUSIC_U') && !cookieData.includes('MUSIC_A')) {
                return { valid: false, error: '网易云音乐Cookie需要包含MUSIC_U或MUSIC_A' }
            }
        }

        if (platform === 'tencent') {
            if (!cookieData.includes('uin') && !cookieData.includes('qqmusic_key')) {
                return { valid: false, error: 'QQ音乐Cookie需要包含uin或qqmusic_key' }
            }
        }

        if (platform === 'qishui') {
            if (!/(?:^|;\s*)(?:sessionid|sessionid_ss|sid_guard|uid_tt|passport_csrf_token)=/i.test(cookieData)) {
                return { valid: false, error: '汽水音乐 Cookie 需要包含 sessionid 等登录字段' }
            }
        }

        if (platform === 'kugou') {
            if (!/(?:^|;\s*)token=/i.test(cookieData) || !/(?:^|;\s*)userid=/i.test(cookieData)) {
                return { valid: false, error: '酷狗音乐 Cookie 需要同时包含 token 和 userid 登录字段' }
            }
        }

        return { valid: true }
    }

    async addCookie(platform, cookieData, note = '', username = 'system', skipValidation = false, metadata = {}) {
        const formatValidation = this.validateCookieFormat(platform, cookieData)
        if (!formatValidation.valid) {
            return { success: false, error: formatValidation.error }
        }

        const contributionKey = String(metadata?.contributionKey || '').trim()
        const legacyNote = String(metadata?.legacyNote || '').trim()
        if (note || contributionKey) {
            for (const [existingId, existingCookie] of this.cookies) {
                const sameContribution = contributionKey && existingCookie.platform === platform && (
                    existingCookie.contributionKey === contributionKey
                    || existingCookie.note === legacyNote
                )
                if (existingCookie.platform === platform && (existingCookie.note === note || sameContribution)) {
                    const updateResult = await this.updateCookie(existingId, {
                        cookie: cookieData,
                        note,
                        source: metadata.source || existingCookie.source,
                        contributionKey: contributionKey || existingCookie.contributionKey,
                        providerName: metadata.providerName || existingCookie.providerName,
                        contributionToken: String(metadata.contributionToken || existingCookie.contributionToken || '').trim(),
                    }, username, skipValidation, { trusted: true })
                    if (updateResult.success) {
                        await this.addLog('cookie_update', `覆盖${platform} Cookie: ${note}`, username)
                    }
                    return updateResult
                }
            }
        }

        const id = this.generateId()
        const cookie = {
            id,
            platform,
            cookie: cookieData,
            note,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            createdBy: username,
            isActive: true,
            isValid: null,
            validatedAt: null,
            userInfo: null,
            validationError: null
            ,source: metadata.source || 'admin'
            ,contributionKey: contributionKey || ''
            ,providerName: String(metadata.providerName || '').trim().slice(0, 40)
            ,contributionToken: String(metadata.contributionToken || '').trim()
        }

        if (!skipValidation) {
            const onlineValidation = await validateCookieOnline(platform, cookieData)
            cookie.isValid = onlineValidation.valid
            cookie.validatedAt = Date.now()
            cookie.userInfo = onlineValidation.userInfo
            cookie.validationError = onlineValidation.error

            if (!onlineValidation.valid) {
                return { 
                    success: false, 
                    error: `Cookie验证失败: ${onlineValidation.error}`,
                    validationError: onlineValidation.error
                }
            }
        }
        
        this.cookies.set(id, cookie)
        await this.addLog('cookie_add', `添加${platform} Cookie: ${note || id}`, username)
        await this.saveToFile(['cookies', 'logs'])
        
        return { success: true, data: cookie }
    }

    async verifyCookie(id, username = 'system') {
        const cookie = this.cookies.get(id)
        if (!cookie) {
            return { success: false, error: 'Cookie不存在' }
        }

        const validation = await validateCookieOnline(cookie.platform, cookie.cookie)
        
        cookie.isValid = validation.valid
        cookie.validatedAt = Date.now()
        cookie.userInfo = validation.userInfo
        cookie.validationError = validation.error
        cookie.updatedAt = Date.now()
        
        this.cookies.set(id, cookie)
        await this.addLog('cookie_verify', `验证${cookie.platform} Cookie: ${cookie.note || id} - ${validation.valid ? '有效' : '无效'}`, username)
        await this.saveToFile(['cookies', 'logs'])
        
        return { 
            success: true, 
            data: {
                id: cookie.id,
                isValid: cookie.isValid,
                validatedAt: cookie.validatedAt,
                userInfo: cookie.userInfo,
                validationError: cookie.validationError
            }
        }
    }

    async updateCookie(id, updates, username = 'system', skipValidation = false, options = {}) {
        const cookie = this.cookies.get(id)
        if (!cookie) {
            return { success: false, error: 'Cookie不存在' }
        }
        const allowedFields = options?.trusted ? ALLOWED_INTERNAL_COOKIE_FIELDS : ALLOWED_PUBLIC_COOKIE_FIELDS
        const safeUpdates = {}
        for (const [key, value] of Object.entries(updates || {})) {
            if (allowedFields.has(key)) safeUpdates[key] = value
        }

        if (safeUpdates.cookie) {
            const formatValidation = this.validateCookieFormat(cookie.platform, safeUpdates.cookie)
            if (!formatValidation.valid) {
                return { success: false, error: formatValidation.error }
            }

            if (!skipValidation && safeUpdates.cookie !== cookie.cookie) {
                const onlineValidation = await validateCookieOnline(cookie.platform, safeUpdates.cookie)
                safeUpdates.isValid = onlineValidation.valid
                safeUpdates.validatedAt = Date.now()
                safeUpdates.userInfo = onlineValidation.userInfo
                safeUpdates.validationError = onlineValidation.error

                if (!onlineValidation.valid) {
                    return { 
                        success: false, 
                        error: `Cookie验证失败: ${onlineValidation.error}`,
                        validationError: onlineValidation.error
                    }
                }
            }
        }

        const updatedCookie = {
            ...cookie,
            ...safeUpdates,
            ...(safeUpdates.cookie && safeUpdates.cookie !== cookie.cookie ? { urlErrorCount: 0, lastFailedSongmid: '', tencentVerificationSongmid: '', tencentCooldownUntil: 0 } : {}),
            updatedAt: Date.now()
        }
        
        this.cookies.set(id, updatedCookie)
        await this.addLog('cookie_update', `更新${cookie.platform} Cookie: ${cookie.note || id}`, username)
        await this.saveToFile(['cookies', 'logs'])
        
        return { success: true, data: updatedCookie }
    }

    async deleteCookie(id, username = 'system') {
        const cookie = this.cookies.get(id)
        if (!cookie) {
            return { success: false, error: 'Cookie不存在' }
        }

        this.cookies.delete(id)
        await this.addLog('cookie_delete', `删除${cookie.platform} Cookie: ${cookie.note || id}`, username)
        await this.saveToFile(['cookies', 'logs'])
        
        return { success: true }
    }

    getCookie(id) {
        return this.cookies.get(id)
    }

    getCookies(platform = null) {
        let cookies = Array.from(this.cookies.values())
        if (platform) {
            cookies = cookies.filter(c => c.platform === platform)
        }
        return cookies.sort((a, b) => {
            const membershipRank = Number(cookieHasMembership(a)) - Number(cookieHasMembership(b))
            if (membershipRank) return membershipRank
            const platformRank = (COOKIE_PLATFORM_ORDER[a.platform] ?? Number.MAX_SAFE_INTEGER)
                - (COOKIE_PLATFORM_ORDER[b.platform] ?? Number.MAX_SAFE_INTEGER)
            if (platformRank) return platformRank
            return Number(b.createdAt || 0) - Number(a.createdAt || 0)
        })
    }

    getActiveCookie(platform) {
        const cookies = this.getCookies(platform).filter(c => c.isActive && isCookieAvailable(c))
        return selectActiveCookie(cookies)
    }

    getFmPriorityCookieId(platform) {
        return this.config.fmPriorityCookieIds?.[platform] || null
    }

    getActiveCookieForFm(platform) {
        const cookies = this.getCookies(platform).filter(c => c.isActive && isFmCookieAvailable(c))
        const priorityId = this.getFmPriorityCookieId(platform)
        if (priorityId) {
            const priorityCookie = cookies.find(cookie => cookie.id === priorityId)
            if (priorityCookie) return priorityCookie
        }
        return selectFmCookie(cookies)
    }

    getFallbackCookieForFm(platform, excludedId = []) {
        const excludedIds = new Set(Array.isArray(excludedId) ? excludedId : [excludedId])
        const excludedCookies = new Set([...excludedIds].map(id => this.getCookie(id)?.cookie).filter(Boolean))
        const candidates = this.getCookies(platform).filter(cookie =>
            !excludedIds.has(cookie.id)
            && !excludedCookies.has(cookie.cookie)
            && cookie.isActive
            && isFmCookieAvailable(cookie)
        )
        if (!candidates.length) return null
        const vipCandidates = candidates.filter(cookie => cookie.userInfo && cookieCanPlayRequirement(cookie, 'VIP'))
        const pool = vipCandidates.length ? vipCandidates : candidates
        return pool[Math.floor(Math.random() * pool.length)]
    }

    async recordCookieFmFailure(id) {
        const cookie = this.cookies.get(id)
        if (!cookie) return
        cookie.fmErrorCount = (Number(cookie.fmErrorCount) || 0) + 1
        cookie.fmCooldownUntil = Date.now() + 30 * 1000
    }

    async recordCookieFmSuccess(id) {
        const cookie = this.cookies.get(id)
        if (!cookie) return
        cookie.fmErrorCount = 0
        cookie.fmCooldownUntil = 0
        cookie.fmSuccessCount = (Number(cookie.fmSuccessCount) || 0) + 1
        await this.saveToFile(['cookies'], { defer: true, delayMs: STATS_SAVE_DELAY_MS })
    }

    async recordCookieRequestSuccess(id) {
        const cookie = this.cookies.get(id)
        if (!cookie) return
        cookie.requestSuccessCount = (Number(cookie.requestSuccessCount) || 0) + 1
        await this.saveToFile(['cookies'], { defer: true, delayMs: STATS_SAVE_DELAY_MS })
    }

    async setFmPriorityCookie(platform, cookieId, operator = 'system') {
        if (!['netease', 'tencent', 'qishui', 'kugou'].includes(platform)) {
            return { success: false, error: '无效的平台类型' }
        }
        const id = String(cookieId || '').trim()
        if (id) {
            const cookie = this.cookies.get(id)
            if (!cookie || cookie.platform !== platform) {
                return { success: false, error: '指定的 Cookie 不存在或平台不匹配' }
            }
        }
        this.config.fmPriorityCookieIds = { ...(this.config.fmPriorityCookieIds || {}) }
        if (id) this.config.fmPriorityCookieIds[platform] = id
        else delete this.config.fmPriorityCookieIds[platform]
        await this.addLog('config_update', `更新${platform} FM 优先账号: ${id || '已清空'}`, operator)
        await this.saveToFile(['config', 'logs'])
        return { success: true, data: this.getConfig() }
    }

    /**
     * 根据音质要求智能选择 cookie
     * @param {string} platform - 平台名称
     * @param {string} quality - 音质等级
     * @returns {object|null} - 选中的 cookie 或 null
     */
    getActiveCookieForQuality(platform, quality = 'standard', preferFm = false) {
        const cookies = this.getCookies(platform).filter(c => c.isActive && isCookieAvailable(c))
        if (cookies.length === 0) return null
        const candidates = preferFm
            ? cookies.map(cookie => ({ ...cookie, fmPriority: cookie.id === this.getFmPriorityCookieId(platform) }))
            : cookies
        return selectCookieForQuality(candidates, quality, platform, preferFm)
    }

    getFallbackCookieForQuality(platform, quality, excludedId) {
        const excludedIds = new Set(Array.isArray(excludedId) ? excludedId : [excludedId])
        const excludedCookies = new Set([...excludedIds].map(id => this.getCookie(id)?.cookie).filter(Boolean))
        const requirement = getQualityRequirement(quality, platform)
        const cookies = this.getCookies(platform).filter(cookie =>
            !excludedIds.has(cookie.id) && !excludedCookies.has(cookie.cookie) && cookie.isActive && isCookieAvailable(cookie)
            && cookie.userInfo && cookieCanPlayRequirement(cookie, 'VIP')
            && (platform === 'tencent' || (cookie.userInfo && cookieCanPlayRequirement(cookie, requirement))))
        if (platform === 'tencent') return selectCookieForQuality(cookies, quality, platform)
        return selectRandomCookie(cookies)
    }

    async recordCookieUrlFailure(id, songmid = '', verificationRequired = false) {
        const cookie = this.cookies.get(id)
        if (!cookie) return
        cookie.urlErrorCount = (cookie.urlErrorCount || 0) + 1
        if (cookie.platform === 'tencent') {
            if (songmid) cookie.lastFailedSongmid = songmid
            // 冷却窗口结束后仍然只是普通的取流失败，说明后续请求已不再要求滑块验证，
            // 残留的待处理标记必须清掉，否则管理端顶部会一直挂着一个打不开的账号。
            if (!verificationRequired && cookie.tencentVerificationSongmid && Number(cookie.tencentCooldownUntil) <= Date.now()) {
                cookie.tencentVerificationSongmid = ''
                cookie.tencentCooldownUntil = 0
            }
            if (verificationRequired) {
                cookie.tencentSliderCount = (Number(cookie.tencentSliderCount) || 0) + 1
                cookie.tencentVerificationSongmid = songmid
                cookie.tencentCooldownUntil = Date.now() + TENCENT_SLIDER_COOLDOWN
            }
        }
        await this.saveToFile(['cookies'], { defer: true })
    }

    async recordCookieUrlSuccess(id) {
        const cookie = this.cookies.get(id)
        if (!cookie || cookie.platform !== 'tencent' || (!cookie.urlErrorCount && !cookie.lastFailedSongmid && !cookie.tencentVerificationSongmid && !cookie.tencentCooldownUntil)) return
        cookie.urlErrorCount = 0
        cookie.lastFailedSongmid = ''
        cookie.tencentVerificationSongmid = ''
        cookie.tencentCooldownUntil = 0
        await this.saveToFile(['cookies'], { defer: true })
    }

    /**
     * 清除 QQ 音乐滑块的待处理状态。
     *
     * 滑块标记只有两个有效来源：内存里的官方挑战（5 分钟）和持久化的冷却窗口（1 小时）。
     * 两者都失效、或探测确认 QQ 已不再要求验证时，标记就是残留；保留它会让管理端顶部
     * 一直显示一个点开却「没有滑块」的账号。
     */
    async clearTencentSliderState(id) {
        const cookie = this.cookies.get(id)
        if (!cookie || cookie.platform !== 'tencent') return
        if (!cookie.tencentVerificationSongmid && !cookie.tencentCooldownUntil) return
        cookie.tencentVerificationSongmid = ''
        cookie.tencentCooldownUntil = 0
        await this.saveToFile(['cookies'])
    }

    /**
     * 判断指定音质是否需要 SVIP
     * @param {string} quality - 音质等级
     * @param {string} platform - 平台名称
     * @returns {boolean}
     */
    isQualityRequiresSvip(quality, platform) {
        return Boolean(quality) && isValidQuality(platform, quality)
            && getQualityRequirement(quality, platform) === 'SVIP'
    }

    isAccountLocked(username) {
        const lockInfo = this.lockedAccounts.get(username)
        if (!lockInfo) return false
        
        if (Date.now() > lockInfo.lockedUntil) {
            this.lockedAccounts.delete(username)
            this.loginAttempts.delete(username)
            return false
        }
        return true
    }

    getLockRemainingTime(username) {
        const lockInfo = this.lockedAccounts.get(username)
        if (!lockInfo) return 0
        return Math.ceil((lockInfo.lockedUntil - Date.now()) / 1000 / 60)
    }

    pruneSecurityMaps() {
        const now = Date.now()
        for (const [account, lockInfo] of this.lockedAccounts) {
            if (!lockInfo || now > Number(lockInfo.lockedUntil || 0)) {
                this.lockedAccounts.delete(account)
                this.loginAttempts.delete(account)
            }
        }
        while (this.loginAttempts.size > MAX_SECURITY_ENTRIES) {
            const oldest = this.loginAttempts.keys().next().value
            if (oldest === undefined) break
            this.loginAttempts.delete(oldest)
        }
        while (this.lockedAccounts.size > MAX_SECURITY_ENTRIES) {
            const oldest = this.lockedAccounts.keys().next().value
            if (oldest === undefined) break
            this.lockedAccounts.delete(oldest)
        }
    }

    recordFailedLogin(username) {
        this.pruneSecurityMaps()
        const attempts = this.loginAttempts.get(username) || 0
        this.loginAttempts.set(username, attempts + 1)
        
        if (this.loginAttempts.get(username) >= MAX_LOGIN_ATTEMPTS) {
            this.lockedAccounts.set(username, {
                lockedAt: Date.now(),
                lockedUntil: Date.now() + LOCKOUT_DURATION,
                attempts: this.loginAttempts.get(username)
            })
        }
        void this.saveToFile(['security'], { defer: true })
    }

    clearFailedLogins(username) {
        const hadAttempt = this.loginAttempts.delete(username)
        const hadLock = this.lockedAccounts.delete(username)
        if (hadAttempt || hadLock) void this.saveToFile(['security'], { defer: true })
    }

    async authenticateUser(username, password) {
        if (this.isAccountLocked(username)) {
            const remaining = this.getLockRemainingTime(username)
            return { 
                success: false, 
                error: `账户已被锁定，请在 ${remaining} 分钟后重试`,
                locked: true,
                remainingMinutes: remaining
            }
        }

        const user = this.users.get(username)
        if (!user) {
            this.recordFailedLogin(username)
            return { success: false, error: '用户不存在' }
        }

        const passwordCheck = this.verifyPassword(password, user.password)
        if (!passwordCheck.valid) {
            this.recordFailedLogin(username)
            const attempts = this.loginAttempts.get(username) || 0
            const remaining = MAX_LOGIN_ATTEMPTS - attempts
            if (remaining > 0) {
                return { success: false, error: `密码错误，还剩 ${remaining} 次尝试机会` }
            } else {
                return { 
                    success: false, 
                    error: '登录失败次数过多，账户已被锁定 15 分钟',
                    locked: true 
                }
            }
        }
        if (passwordCheck.needsRehash) {
            user.password = this.hashPassword(password)
        }

        this.clearFailedLogins(username)

        if (user.twoFactorEnabled) {
            if (passwordCheck.needsRehash) {
                this.users.set(username, user)
                await this.saveToFile(['users'])
            }
            return {
                success: true,
                require2FA: true,
                data: {
                    username: user.username,
                    role: user.role
                }
            }
        }

        const token = this.generateSessionToken()
        user.token = token
        user.tokenExpiresAt = Date.now() + SESSION_TOKEN_TTL_MS
        user.lastLogin = Date.now()
        this.users.set(username, user)
        
        await this.addLog('user_login', `用户登录: ${username}`, username)
        await this.saveToFile(['users', 'logs'])
        
        return { 
            success: true, 
            data: { 
                username: user.username, 
                role: user.role,
                token 
            } 
        }
    }

    async verify2FALogin(username, code) {
        if (this.isAccountLocked(username)) {
            const remaining = this.getLockRemainingTime(username)
            return {
                success: false,
                error: `账户已被锁定，请在 ${remaining} 分钟后重试`,
                locked: true,
                remainingMinutes: remaining
            }
        }
        const user = this.users.get(username)
        if (!user || !user.twoFactorEnabled) {
            return { success: false, error: '2FA未启用' }
        }

        if (!this.verify2FACode(username, code)) {
            this.recordFailedLogin(username)
            return { success: false, error: '验证码错误' }
        }

        this.clearFailedLogins(username)

        const token = this.generateSessionToken()
        user.token = token
        user.tokenExpiresAt = Date.now() + SESSION_TOKEN_TTL_MS
        user.lastLogin = Date.now()
        this.users.set(username, user)

        await this.addLog('user_login', `用户登录(2FA): ${username}`, username)
        await this.saveToFile(['users', 'logs'])

        return {
            success: true,
            data: {
                username: user.username,
                role: user.role,
                token
            }
        }
    }

    setup2FA(username) {
        const user = this.users.get(username)
        if (!user) {
            return { success: false, error: '用户不存在' }
        }

        const secret = generateSecret()

        user.twoFactorTempSecret = secret
        this.users.set(username, user)

        const issuer = 'Meting-API'
        const accountName = username
        const otpAuthUrl = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`

        return {
            success: true,
            data: {
                secret,
                otpAuthUrl
            }
        }
    }

    async enable2FA(username, code) {
        const user = this.users.get(username)
        if (!user) {
            return { success: false, error: '用户不存在' }
        }

        if (!user.twoFactorTempSecret) {
            return { success: false, error: '请先获取2FA设置信息' }
        }

        const currentCode = generateTOTP(user.twoFactorTempSecret)
        if (code !== currentCode) {
            const prevCounter = Math.floor(Date.now() / 1000 / 30) - 1
            const prevCode = generateTOTPForCounter(user.twoFactorTempSecret, prevCounter)
            if (code !== prevCode) {
                return { success: false, error: '验证码错误，请重新输入' }
            }
        }

        user.twoFactorSecret = user.twoFactorTempSecret
        user.twoFactorEnabled = true
        delete user.twoFactorTempSecret
        this.users.set(username, user)

        await this.addLog('2fa_enable', `启用双因素认证: ${username}`, username)
        await this.saveToFile(['users', 'logs'])

        return { success: true }
    }

    async disable2FA(username, password) {
        const user = this.users.get(username)
        if (!user) {
            return { success: false, error: '用户不存在' }
        }

        if (!this.verifyPassword(password, user.password).valid) {
            return { success: false, error: '密码错误' }
        }

        user.twoFactorEnabled = false
        delete user.twoFactorSecret
        delete user.twoFactorTempSecret
        this.users.set(username, user)

        await this.addLog('2fa_disable', `禁用双因素认证: ${username}`, username)
        await this.saveToFile(['users', 'logs'])

        return { success: true }
    }

    verify2FACode(username, code) {
        const user = this.users.get(username)
        if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
            return false
        }

        const currentCode = generateTOTP(user.twoFactorSecret)
        if (code === currentCode) return true

        const prevCounter = Math.floor(Date.now() / 1000 / 30) - 1
        const prevCode = generateTOTPForCounter(user.twoFactorSecret, prevCounter)
        if (code === prevCode) return true

        return false
    }

    get2FAStatus(username) {
        const user = this.users.get(username)
        if (!user) {
            return { enabled: false }
        }
        return { enabled: user.twoFactorEnabled || false }
    }

    async logoutUser(username) {
        const user = this.users.get(username)
        if (user) {
            delete user.token
            delete user.tokenExpiresAt
            this.users.set(username, user)
            await this.addLog('user_logout', `用户登出: ${username}`, username)
            await this.saveToFile(['users', 'logs'])
        }
        return { success: true }
    }

    validateToken(username, token) {
        const user = this.users.get(username)
        if (!user || !user.token || !token) return false
        if (user.tokenExpiresAt && Date.now() > Number(user.tokenExpiresAt)) {
            delete user.token
            delete user.tokenExpiresAt
            this.users.set(username, user)
            void this.saveToFile(['users'], { defer: true })
            return false
        }
        return safeEqualString(user.token, String(token))
    }

    async addUser(userData, operator = 'system') {
        if (this.users.has(userData.username)) {
            return { success: false, error: '用户名已存在' }
        }

        const user = {
            username: userData.username,
            password: this.hashPassword(userData.password),
            role: userData.role || 'user',
            createdAt: Date.now(),
            createdBy: operator
        }
        
        this.users.set(userData.username, user)
        await this.addLog('user_add', `添加用户: ${userData.username}`, operator)
        await this.saveToFile(['users', 'logs'])
        
        return { success: true, data: { username: user.username, role: user.role } }
    }

    async updateUser(username, updates, operator = 'system', options = {}) {
        const user = this.users.get(username)
        if (!user) {
            return { success: false, error: '用户不存在' }
        }
        const safeUpdates = {}
        if (typeof updates?.newUsername === 'string' && updates.newUsername.trim()) {
            safeUpdates.newUsername = updates.newUsername.trim()
        }
        if (typeof updates?.password === 'string' && updates.password.length > 0) {
            safeUpdates.password = updates.password
        }
        if (options?.allowRoleChange !== false && (updates?.role === 'admin' || updates?.role === 'user')) {
            safeUpdates.role = updates.role
        }
        const passwordChanged = Boolean(safeUpdates.password)
        const roleChanged = Boolean(safeUpdates.role && safeUpdates.role !== user.role)

        if (safeUpdates.newUsername && safeUpdates.newUsername !== username) {
            if (this.users.has(safeUpdates.newUsername)) {
                return { success: false, error: '新用户名已存在' }
            }
            
            const newUser = { ...user, username: safeUpdates.newUsername }
            this.users.delete(username)
            this.users.set(safeUpdates.newUsername, newUser)
            
            if (safeUpdates.password) {
                newUser.password = this.hashPassword(safeUpdates.password)
            }
            if (safeUpdates.role) {
                newUser.role = safeUpdates.role
            }
            let nextToken
            if (passwordChanged || roleChanged) {
                if (options?.issueSessionToken) {
                    nextToken = this.generateSessionToken()
                    newUser.token = nextToken
                    newUser.tokenExpiresAt = Date.now() + SESSION_TOKEN_TTL_MS
                } else {
                    delete newUser.token
                    delete newUser.tokenExpiresAt
                }
            }
            
            await this.addLog('user_update', `更新用户: ${username} -> ${safeUpdates.newUsername}`, operator)
            await this.saveToFile(['users', 'logs'])
            
            return { success: true, data: { username: safeUpdates.newUsername, role: newUser.role, renamed: true, ...(nextToken ? { token: nextToken } : {}) } }
        }

        if (safeUpdates.password) {
            user.password = this.hashPassword(safeUpdates.password)
        }
        if (safeUpdates.role) {
            user.role = safeUpdates.role
        }
        let nextToken
        if (passwordChanged || roleChanged) {
            if (options?.issueSessionToken) {
                nextToken = this.generateSessionToken()
                user.token = nextToken
                user.tokenExpiresAt = Date.now() + SESSION_TOKEN_TTL_MS
            } else {
                delete user.token
                delete user.tokenExpiresAt
            }
        }
        
        this.users.set(username, user)
        await this.addLog('user_update', `更新用户: ${username}`, operator)
        await this.saveToFile(['users', 'logs'])
        
        return { success: true, data: { username: user.username, role: user.role, ...(nextToken ? { token: nextToken } : {}) } }
    }

    async deleteUser(username, operator = 'system') {
        if (username === 'admin') {
            return { success: false, error: '不能删除管理员账户' }
        }

        if (!this.users.has(username)) {
            return { success: false, error: '用户不存在' }
        }

        this.users.delete(username)
        await this.addLog('user_delete', `删除用户: ${username}`, operator)
        await this.saveToFile(['users', 'logs'])
        
        return { success: true }
    }

    getUsers() {
        return Array.from(this.users.values()).map(u => ({
            username: u.username,
            role: u.role,
            createdAt: u.createdAt,
            lastLogin: u.lastLogin
        }))
    }

    getAdminPath() {
        return this.config.adminPath || null
    }

    async setAdminPath(newPath, operator = 'system') {
        if (!newPath || typeof newPath !== 'string') {
            return { success: false, error: '路径不能为空' }
        }

        const sanitizedPath = newPath.replace(/^\/+|\/+$/g, '').replace(/[^a-zA-Z0-9_-]/g, '')
        
        if (sanitizedPath.length < 3) {
            return { success: false, error: '路径长度至少为3个字符' }
        }

        if (sanitizedPath === 'api' || sanitizedPath === 'test') {
            return { success: false, error: '不能使用保留路径' }
        }

        this.config.adminPath = sanitizedPath
        await this.addLog('config_update', `修改管理后台路径: ${sanitizedPath}`, operator)
        await this.saveToFile(['config', 'logs'])
        
        return { success: true, data: { adminPath: sanitizedPath } }
    }

    getConfig() {
        return {
            openmusicAuthEnabled: this.isOpenmusicAuthEnabled(),
            backupEnabled: this.isBackupEnabled(),
            adminPath: this.config.adminPath || null,
            webhookUrl: this.config.webhookUrl || null,
            monitorEnabled: this.config.monitorEnabled || false,
            monitorInterval: this.config.monitorInterval || 60,
            qishuiSignerUrl: this.config.qishuiSignerUrl || null,
            loudnessServiceUrl: this.config.loudnessServiceUrl || null,
            fmPriorityCookieIds: { ...(this.config.fmPriorityCookieIds || {}) },
        }
    }

    isBackupEnabled() {
        return this.config.backupEnabled !== false
    }

    async setBackupEnabled(enabled, operator = 'system') {
        if (typeof enabled !== 'boolean') return { success: false, error: '数据备份开关必须是布尔值' }
        this.config.backupEnabled = enabled
        await this.addLog('config_update', `${enabled ? '开启' : '关闭'}每日数据备份`, operator)
        await this.saveToFile(['config', 'logs'])
        this.syncBackupSchedule()
        return { success: true, data: { backupEnabled: enabled } }
    }

    isOpenmusicAuthEnabled() {
        return this.config.openmusicAuthEnabled !== false
    }

    async setOpenmusicAuthEnabled(enabled, operator = 'system') {
        if (typeof enabled !== 'boolean') return { success: false, error: 'OpenMusic 授权开关必须是布尔值' }
        this.config.openmusicAuthEnabled = enabled
        await this.addLog('config_update', `${enabled ? '开启' : '关闭'} OpenMusic 授权校验`, operator)
        await this.saveToFile(['config', 'logs'])
        return { success: true, data: { openmusicAuthEnabled: enabled } }
    }

    getQishuiSignerUrl() {
        return this.config.qishuiSignerUrl || ''
    }

    async setQishuiSignerUrl(url, operator = 'system') {
        const value = String(url || '').trim().replace(/\/+$/, '')
        if (value && !/^https?:\/\//i.test(value)) return { success: false, error: '签名接口地址必须是 http 或 https URL' }
        this.config.qishuiSignerUrl = value || null
        await this.addLog('config_update', `更新汽水签名接口地址: ${value || '已清空'}`, operator)
        await this.saveToFile(['config', 'logs'])
        return { success: true, data: { qishuiSignerUrl: value || null } }
    }
    getLoudnessServiceUrl() {
        return this.config.loudnessServiceUrl || ''
    }

    async setLoudnessServiceUrl(url, operator = 'system') {
        const value = String(url || '').trim().replace(/\/+$/, '')
        if (value && !/^https?:\/\//i.test(value)) return { success: false, error: '响度服务地址必须是 http 或 https URL' }
        this.config.loudnessServiceUrl = value || null
        await this.addLog('config_update', `更新响度辅助服务地址: ${value || '已清空'}`, operator)
        await this.saveToFile(['config', 'logs'])
        return { success: true, data: { loudnessServiceUrl: value || null } }
    }
    getWebhookConfig() {
        return {
            url: this.config.webhookUrl || null,
            enabled: this.config.webhookEnabled || false,
            contentType: this.config.webhookContentType || 'application/json',
            headers: this.config.webhookHeaders || {},
            bodyTemplate: this.config.webhookBodyTemplate || null
        }
    }

    async setWebhookConfig(config, operator = 'system') {
        if (config.url !== undefined) {
            if (config.url && !this.isValidWebhookUrl(config.url)) {
                return { success: false, error: '无效的Webhook URL格式' }
            }
            this.config.webhookUrl = config.url || null
        }
        if (config.enabled !== undefined) {
            this.config.webhookEnabled = config.enabled
        }
        if (config.contentType !== undefined) {
            this.config.webhookContentType = config.contentType || 'application/json'
        }
        if (config.headers !== undefined) {
            if (typeof config.headers === 'string') {
                try {
                    this.config.webhookHeaders = JSON.parse(config.headers)
                } catch {
                    return { success: false, error: 'Headers JSON格式无效' }
                }
            } else {
                this.config.webhookHeaders = config.headers
            }
        }
        if (config.bodyTemplate !== undefined) {
            if (typeof config.bodyTemplate === 'string') {
                try {
                    JSON.parse(config.bodyTemplate)
                    this.config.webhookBodyTemplate = config.bodyTemplate
                } catch {
                    return { success: false, error: 'Body模板JSON格式无效' }
                }
            } else {
                this.config.webhookBodyTemplate = config.bodyTemplate ? JSON.stringify(config.bodyTemplate) : null
            }
        }
        
        await this.addLog('webhook_update', `更新Webhook配置`, operator)
        await this.saveToFile(['config', 'logs'])
        
        return { success: true, data: this.getWebhookConfig() }
    }

    isValidWebhookUrl(url) {
        try {
            const parsed = new URL(url)
            if (!['http:', 'https:'].includes(parsed.protocol)) return false
            return !isPrivateOrMetadataHost(parsed.hostname)
        } catch {
            return false
        }
    }

    getMonitorConfig() {
        return {
            enabled: this.config.monitorEnabled || false,
            interval: this.config.monitorInterval || 60
        }
    }

    async setMonitorConfig(config, operator = 'system') {
        if (config.enabled !== undefined) {
            this.config.monitorEnabled = config.enabled
        }
        if (config.interval !== undefined) {
            const interval = parseInt(config.interval)
            if (isNaN(interval) || interval < 5) {
                return { success: false, error: '监测间隔不能小于5分钟' }
            }
            if (interval > 1440) {
                return { success: false, error: '监测间隔不能超过1440分钟(24小时)' }
            }
            this.config.monitorInterval = interval
        }
        
        await this.addLog('monitor_update', `更新监测配置: 启用=${this.config.monitorEnabled}, 间隔=${this.config.monitorInterval}分钟`, operator)
        await this.saveToFile(['config', 'logs'])
        
        return { success: true, data: this.getMonitorConfig() }
    }

    async addMonitorLog(logData) {
        const log = {
            id: this.generateId(),
            timestamp: Date.now(),
            ...logData
        }
        
        this.monitorLogs.push(log)
        if (this.monitorLogs.length > MAX_MONITOR_LOGS_IN_MEMORY) {
            this.monitorLogs.splice(0, this.monitorLogs.length - MAX_MONITOR_LOGS_IN_MEMORY)
        }
        
        if (this.monitorLogs.length % 10 === 0) {
            await this.saveToFile(['monitorLogs'], { defer: true })
        }
        
        return log
    }

    getMonitorLogs(limit = 100, offset = 0) {
        return this.monitorLogs
            .slice()
            .reverse()
            .slice(offset, offset + limit)
    }

    async addApiLog(logData) {
        const log = {
            id: this.generateId(),
            timestamp: Date.now(),
            category: logData.category || getApiLogCategory(logData.code, logData.status),
            ...logData,
        }
        const canDeduplicate = Boolean(log.platform && log.cookieId && log.error)
        if (canDeduplicate) {
            const dedupeKey = `${log.platform}\0${log.cookieId}\0${log.path || ''}\0${log.status || ''}\0${log.code || ''}\0${log.error}`
            const cached = this.apiLogDedupeIndex.get(dedupeKey)
            if (cached && log.timestamp - Number(cached.timestamp || 0) <= API_LOG_DEDUPE_WINDOW_MS && this.apiLogs.includes(cached)) {
                return cached
            }
            this.apiLogDedupeIndex.set(dedupeKey, log)
            if (this.apiLogDedupeIndex.size > MAX_API_LOGS_IN_MEMORY) {
                for (const [key, entry] of this.apiLogDedupeIndex) {
                    if (log.timestamp - Number(entry.timestamp || 0) > API_LOG_DEDUPE_WINDOW_MS) {
                        this.apiLogDedupeIndex.delete(key)
                    }
                }
            }
        }
        this.apiLogs.push(log)
        if (this.apiLogs.length > MAX_API_LOGS_IN_MEMORY) {
            this.apiLogs.splice(0, this.apiLogs.length - MAX_API_LOGS_IN_MEMORY)
        }
        await this.saveToFile(['apiLogs'], { defer: true })
        return log
    }

    getApiLogs(limit = 100, offset = 0) {
        return this.apiLogs.slice().reverse().slice(offset, offset + limit)
    }

    generateApiToken() {
        const bytes = nodeCrypto.randomBytes(32)
        return 'mapi_' + bytes.toString('base64url')
    }

    async createApiToken(name, permissions = [], operator = 'system') {
        const id = this.generateId()
        const token = this.generateApiToken()
        
        const tokenData = {
            id,
            name,
            token,
            permissions,
            createdAt: Date.now(),
            createdBy: operator,
            lastUsedAt: null,
            usageCount: 0
        }
        
        this.apiTokens.set(id, tokenData)
        await this.addLog('api_token_create', `创建API Token: ${name}`, operator)
        await this.saveToFile(['apiTokens', 'logs'])
        
        return { success: true, data: tokenData }
    }

    getApiTokens() {
        return Array.from(this.apiTokens.values())
            .map(t => ({
                id: t.id,
                name: t.name,
                permissions: t.permissions,
                createdAt: t.createdAt,
                createdBy: t.createdBy,
                lastUsedAt: t.lastUsedAt,
                usageCount: t.usageCount
            }))
            .sort((a, b) => b.createdAt - a.createdAt)
    }

    getApiToken(id) {
        return this.apiTokens.get(id) || null
    }

    validateApiToken(token) {
        if (typeof token !== 'string' || !token) return { valid: false }
        let matchedId = null
        let matchedData = null
        for (const [id, tokenData] of this.apiTokens) {
            if (safeEqualString(tokenData.token, token)) {
                matchedId = id
                matchedData = tokenData
            }
        }
        if (matchedData) {
            matchedData.lastUsedAt = Date.now()
            matchedData.usageCount = (matchedData.usageCount || 0) + 1
            this.apiTokens.set(matchedId, matchedData)
            void this.saveToFile(['apiTokens'], { defer: true, delayMs: STATS_SAVE_DELAY_MS })
            return { valid: true, tokenData: matchedData }
        }
        return { valid: false }
    }

    async deleteApiToken(id, operator = 'system') {
        const tokenData = this.apiTokens.get(id)
        if (!tokenData) {
            return { success: false, error: 'Token不存在' }
        }
        
        this.apiTokens.delete(id)
        await this.addLog('api_token_delete', `删除API Token: ${tokenData.name}`, operator)
        await this.saveToFile(['apiTokens', 'logs'])
        
        return { success: true }
    }

    async updateApiToken(id, updates, operator = 'system') {
        const tokenData = this.apiTokens.get(id)
        if (!tokenData) {
            return { success: false, error: 'Token不存在' }
        }
        
        if (updates.name) {
            tokenData.name = updates.name
        }
        if (updates.permissions !== undefined) {
            tokenData.permissions = updates.permissions
        }
        
        this.apiTokens.set(id, tokenData)
        await this.addLog('api_token_update', `更新API Token: ${tokenData.name}`, operator)
        await this.saveToFile(['apiTokens', 'logs'])
        
        return { success: true, data: tokenData }
    }
}

const store = new DataStore()
await store.init()

export { DataStore }
export default store
