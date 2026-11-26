import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DataStore } from './store.js'

const createdDirs = []

const createTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meting-durability-'))
    createdDirs.push(dir)
    return dir
}

afterEach(() => {
    vi.restoreAllMocks()
    while (createdDirs.length > 0) {
        const dir = createdDirs.pop()
        try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
    }
})

describe('DataStore 持久化与异常恢复防护', () => {
    it('cookies.json 与 api_tokens.json 归零时启动自动从最新备份恢复并修复主文件', async () => {
        const dataDir = createTempDir()
        const writer = new DataStore()
        writer.dataDir = dataDir
        writer.initCookieEncryptionKey()
        await writer.addCookie('netease', 'MUSIC_U=test_valid_cookie_value_123456', '测试账号', 'admin', true)
        const tokenResult = await writer.createApiToken('openmusic-prod', [], 'admin')
        expect(tokenResult.success).toBe(true)
        const backupResult = await writer.performDailyBackup({ date: '2026-11-26', force: true })
        expect(backupResult.success).toBe(true)

        fs.writeFileSync(path.join(dataDir, 'cookies.json'), '')
        fs.writeFileSync(path.join(dataDir, 'api_tokens.json'), '')

        const reader = new DataStore()
        reader.dataDir = dataDir
        reader.initCookieEncryptionKey()
        await reader.loadFromFile()

        expect(reader.cookies.size).toBe(1)
        const recoveredCookie = Array.from(reader.cookies.values())[0]
        expect(recoveredCookie.cookie).toBe('MUSIC_U=test_valid_cookie_value_123456')
        expect(reader.apiTokens.size).toBe(1)
        expect(reader.validateApiToken(tokenResult.data.token).valid).toBe(true)
        expect(reader.corruptedModules.size).toBe(0)

        const healedCookies = JSON.parse(fs.readFileSync(path.join(dataDir, 'cookies.json'), 'utf-8'))
        const healedTokens = JSON.parse(fs.readFileSync(path.join(dataDir, 'api_tokens.json'), 'utf-8'))
        expect(Object.keys(healedCookies)).toHaveLength(1)
        expect(Object.keys(healedTokens)).toHaveLength(1)

        const files = fs.readdirSync(dataDir)
        expect(files.some(name => name.startsWith('cookies.json.corrupt-'))).toBe(true)
        expect(files.some(name => name.startsWith('api_tokens.json.corrupt-'))).toBe(true)
        expect(files.some(name => name.endsWith('.tmp'))).toBe(false)
        await reader.flushPendingWrites()
    })

    it('cookie-encryption.key 损坏时自动从备份恢复密钥并正常解密 Cookie', async () => {
        const dataDir = createTempDir()
        const writer = new DataStore()
        writer.dataDir = dataDir
        writer.initCookieEncryptionKey()
        await writer.addCookie('netease', 'MUSIC_U=key_recovery_cookie_987654', '密钥恢复测试', 'admin', true)
        await writer.performDailyBackup({ date: '2026-11-26', force: true })

        fs.writeFileSync(path.join(dataDir, 'cookie-encryption.key'), '')

        const reader = new DataStore()
        reader.dataDir = dataDir
        reader.initCookieEncryptionKey()
        await reader.loadFromFile()

        expect(reader.cookies.size).toBe(1)
        expect(Array.from(reader.cookies.values())[0].cookie).toBe('MUSIC_U=key_recovery_cookie_987654')
    })

    it('无备份且主文件归零时阻止备份覆盖并禁止后台延迟写覆写损坏文件', async () => {
        const dataDir = createTempDir()
        fs.writeFileSync(path.join(dataDir, 'cookie-encryption.key'), Buffer.alloc(32, 9).toString('base64'))
        fs.writeFileSync(path.join(dataDir, 'cookies.json'), '')

        const reader = new DataStore()
        reader.dataDir = dataDir
        reader.initCookieEncryptionKey()
        await reader.loadFromFile()

        expect(reader.corruptedModules.has('cookies')).toBe(true)
        const backupRes = await reader.performDailyBackup({ date: '2026-11-26' })
        expect(backupRes).toMatchObject({ success: false, skipped: true, reason: 'corrupted_store' })

        await reader.saveToFile(['cookies'], { defer: true, delayMs: 200 })
        await reader.flushPendingWrites()
        expect(fs.readFileSync(path.join(dataDir, 'cookies.json'), 'utf-8')).toBe('')
    })

    it('现有备份非空而内存关键数据为空时拒绝覆盖或删除有效备份', async () => {
        const dataDir = createTempDir()
        const writer = new DataStore()
        writer.dataDir = dataDir
        writer.initCookieEncryptionKey()
        await writer.addCookie('netease', 'MUSIC_U=keep_my_backup_cookie_12345', '保留备份', 'admin', true)
        await writer.createApiToken('keep-token', [], 'admin')
        const day1 = await writer.performDailyBackup({ date: '2026-11-25', force: true })
        expect(day1.success).toBe(true)

        const emptyStore = new DataStore()
        emptyStore.dataDir = dataDir
        emptyStore.initCookieEncryptionKey()
        const day2 = await emptyStore.performDailyBackup({ date: '2026-11-26' })
        expect(day2).toMatchObject({ success: false, skipped: true, reason: 'refuse_empty_overwrite' })
        expect(fs.existsSync(path.join(dataDir, 'backups', '2026-11-25', 'cookies.json'))).toBe(true)
    })

    it('原子写盘执行 fsync 并将高频统计更新合并落盘', async () => {
        const dataDir = createTempDir()
        let asyncSyncCalls = 0
        const originalOpen = fs.promises.open.bind(fs.promises)
        vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
            const handle = await originalOpen(...args)
            const originalSync = handle.sync.bind(handle)
            handle.sync = async () => {
                asyncSyncCalls += 1
                return originalSync()
            }
            return handle
        })

        const storeInstance = new DataStore()
        storeInstance.dataDir = dataDir
        storeInstance.initCookieEncryptionKey()
        const added = await storeInstance.addCookie('netease', 'MUSIC_U=stats_flush_cookie_123456', '统计测试', 'admin', true)
        expect(added.success).toBe(true)

        await storeInstance.recordCookieRequestSuccess(added.data.id)
        await storeInstance.recordCookieRequestSuccess(added.data.id)
        expect(storeInstance.dirtyModules.has('cookies')).toBe(true)
        await storeInstance.flushPendingWrites()
        expect(storeInstance.dirtyModules.size).toBe(0)
        expect(asyncSyncCalls).toBeGreaterThan(0)

        const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'cookies.json'), 'utf-8'))
        expect(persisted[added.data.id].requestSuccessCount).toBe(2)
    })
})
