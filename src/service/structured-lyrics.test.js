import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { decompressDeflate } from '../vendor/folia/qrcDecrypt.js'
import { getStructuredLyrics, normalizeStructuredLyrics } from './structured-lyrics.js'
import { findLyrics as findQishuiLyrics } from '../providers/qishui/index.js'
import { adminRoutes } from '../admin/api.js'
import store from '../admin/store.js'

const makeJsonStreamResponse = (payload, status = 200) => {
    const encoded = new TextEncoder().encode(JSON.stringify(payload))
    return {
        ok: status >= 200 && status < 300,
        status,
        body: new ReadableStream({
            start(controller) {
                controller.enqueue(encoded)
                controller.close()
            },
        }),
    }
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe('QRC inflate decompression', () => {
    it('decompresses valid zlib stream followed by 3DES trailing padding bytes', async () => {
        const sampleXml = '<QrcInfos><Lyric_1 LyricContent="[0,1000]你(0,500)好(500,500)"/></QrcInfos>'
        const deflated = deflateSync(Buffer.from(sampleXml, 'utf8'))
        const withTrailingPadding = Buffer.concat([deflated, Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55])])
        const output = await decompressDeflate(withTrailingPadding)
        expect(output).toBe(sampleXml)
    })

    it('rejects corrupt compressed bytes and oversized output', async () => {
        await expect(decompressDeflate(new Uint8Array([0x78, 0x9c, 0xff, 0x00, 0x12]))).rejects.toThrow()
        const hugeDeflated = deflateSync(Buffer.alloc(1024 * 1024 + 64, 65))
        await expect(decompressDeflate(hugeDeflated)).rejects.toThrow()
    })
})

describe('structured lyrics QQ AMLL fallback and Qishui word timing', () => {
    it('queries AMLL with numeric QQ songID before songmid and hides internal fields', async () => {
        const fetchedUrls = []
        vi.stubGlobal('fetch', vi.fn(async (input, init) => {
            const url = String(input)
            fetchedUrls.push(url)
            if (url.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
                const body = JSON.parse(init.body)
                if (body.request.method === 'get_song_detail_yqq') {
                    return makeJsonStreamResponse({
                        code: 0,
                        request: {
                            code: 0,
                            data: {
                                track_info: {
                                    id: 97773,
                                    name: '晴天',
                                    album: { name: '叶惠美' },
                                    singer: [{ name: '周杰伦' }],
                                    interval: 269,
                                },
                            },
                        },
                    })
                }
                return makeJsonStreamResponse({
                    code: 0,
                    request: { code: 0, data: { lyric: '', trans: '', roma: '' } },
                })
            }
            if (url.includes('api.amll.dev/v1/lyrics/get')) {
                const parsed = new URL(url)
                if (parsed.searchParams.get('qqMusicId') === '97773') {
                    return makeJsonStreamResponse({
                        status: 200,
                        data: { format: 'ttml', lyrics: '<tt><span>晴天</span></tt>' },
                    })
                }
                return makeJsonStreamResponse({ status: 404 })
            }
            throw new Error(`unexpected url ${url}`)
        }))

        const result = await getStructuredLyrics('tencent', '0039MnYb0qxYhV', '', { lyric: '[00:28.95]故事的小黄花' })
        expect(result).toEqual({
            version: 1,
            lyric: '[00:28.95]故事的小黄花',
            translation: '',
            romanization: '',
            wordLyric: '<tt><span>晴天</span></tt>',
            wordFormat: 'ttml',
            source: 'amll',
        })
        expect(fetchedUrls.some(url => url.includes('qqMusicId=97773'))).toBe(true)
        expect('qqSongId' in result).toBe(false)
    })

    it('preserves Qishui native word timing as krc while keeping ordinary LRC unchanged', () => {
        const raw = '[14690,6530]<0,210,0>故<210,200,0>事<920,370,0>的'
        const extracted = findQishuiLyrics({ seo_track: { lyric: { content: raw } } })
        expect(extracted.lyric).toBe('[00:14.690]故事的')
        expect(extracted.krc).toBe(raw)
        const structured = normalizeStructuredLyrics(extracted)
        expect(structured.wordFormat).toBe('krc')
        expect(structured.wordLyric).toBe(raw)
        expect(structured.source).toBe('platform')
    })
})

describe('/admin/openmusic structured lyrics route', () => {
    it('returns structured word lyrics when format=json is requested with room cookie', async () => {
        vi.spyOn(store, 'validateApiToken').mockReturnValue({ valid: true, tokenData: { id: 'tok', createdBy: 'openmusic' } })
        vi.spyOn(store, 'isOpenmusicAuthEnabled').mockReturnValue(false)
        vi.stubGlobal('fetch', vi.fn(async (input) => {
            const url = String(input)
            if (url.includes('/luna/h5/seo_track')) {
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        seo_track: {
                            lyric: { content: '[14690,1000]<0,200,0>晴<200,300,0>天' },
                        },
                    }),
                    text: async () => JSON.stringify({
                        seo_track: {
                            lyric: { content: '[14690,1000]<0,200,0>晴<200,300,0>天' },
                        },
                    }),
                }
            }
            throw new Error(`unexpected url ${url}`)
        }))

        const app = new Hono()
        adminRoutes(app)
        const response = await app.request('/admin/openmusic?server=qishui&type=lrc&id=7676337516358617115&format=json', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'sessionid=demo',
            },
        })
        expect(response.status).toBe(200)
        const payload = await response.json()
        expect(payload).toEqual({
            version: 1,
            lyric: '[00:14.690]晴天',
            translation: '',
            romanization: '',
            wordLyric: '[14690,1000]<0,200,0>晴<200,300,0>天',
            wordFormat: 'krc',
            source: 'platform',
        })

        const invalidResponse = await app.request('/admin/openmusic?server=qishui&type=lrc&id=bad/id&format=json', {
            headers: {
                Authorization: 'Bearer test-token',
                'X-OpenMusic-Cookie': 'sessionid=demo',
            },
        })
        expect(invalidResponse.status).toBe(400)
    })
})
