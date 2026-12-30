import { describe, expect, it, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { createStore } from 'vuex'
import { createVuetify } from 'vuetify'
import { ref } from 'vue'
import Hlsstreamer from '@/components/webcams/streamers/Hlsstreamer.vue'
import JMuxerStream from '@/components/webcams/streamers/JMuxerStream.vue'
import WebrtcMediaMTX from '@/components/webcams/streamers/WebrtcMediaMTX.vue'
import WebrtcGo2rtc from '@/components/webcams/streamers/WebrtcGo2rtc.vue'

const mocks = vi.hoisted(() => ({
    hlsSupported: true,
    hlsDestroy: vi.fn(),
    jmuxerDestroy: vi.fn(),
    jmuxerFeed: vi.fn(),
    panelExpanded: null as unknown as { value: boolean },
}))

vi.mock('@/composables/useWebcam', async () => {
    const { ref: vueRef } = await import('vue')
    return {
        useWebcam: () => ({
            convertUrl: (url: string) => url,
            getWrapperStyle: () => ({}),
            generateTransform: () => 'none',
            updateAspectRatioFromVideo: (v: HTMLVideoElement | null) =>
                v?.videoWidth && v?.videoHeight ? v.videoWidth / v.videoHeight : null,
            viewport: vueRef('desktop'),
        }),
    }
})

vi.mock('hls.js', () => {
    class MockHls {
        static isSupported = () => mocks.hlsSupported
        destroy = mocks.hlsDestroy
        loadSource = vi.fn()
        attachMedia = vi.fn()
        on = vi.fn()
    }
    return { default: MockHls }
})

vi.mock('jmuxer', () => {
    class MockJMuxer {
        feed = mocks.jmuxerFeed
        destroy = mocks.jmuxerDestroy
    }
    return { default: MockJMuxer }
})

class MockWebSocket {
    static instances: MockWebSocket[] = []
    url: string
    binaryType = ''
    readyState = 1
    listeners: Record<string, ((ev: never) => void)[]> = {}
    close = vi.fn()
    send = vi.fn()
    constructor(url: string) {
        this.url = url
        MockWebSocket.instances.push(this)
    }
    addEventListener(type: string, fn: (ev: never) => void) {
        ;(this.listeners[type] ||= []).push(fn)
    }
    emitEvent(type: string, ev: unknown) {
        this.listeners[type]?.forEach((fn) => fn(ev as never))
    }
}

class MockPeerConnection {
    static instances: MockPeerConnection[] = []
    onicecandidate: unknown = null
    oniceconnectionstatechange: unknown = null
    ontrack: unknown = null
    iceConnectionState = 'new'
    connectionState = 'new'
    localDescription = { sdp: 'local-sdp' }
    listeners: Record<string, (() => void)[]> = {}
    close = vi.fn()
    addTransceiver = vi.fn(() => ({ receiver: { track: {} } }))
    createOffer = vi.fn(async () => ({ type: 'offer', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' }))
    setLocalDescription = vi.fn(async () => {})
    setRemoteDescription = vi.fn(async () => {})
    addIceCandidate = vi.fn(async () => {})
    addEventListener(type: string, fn: () => void) {
        ;(this.listeners[type] ||= []).push(fn)
    }
    emitEvent(type: string) {
        this.listeners[type]?.forEach((fn) => fn())
    }
    constructor() {
        MockPeerConnection.instances.push(this)
    }
}

const camSettings = (extra: Record<string, unknown> = {}) => ({
    stream_url: 'http://cam/live',
    rotation: 0,
    flip_horizontal: false,
    flip_vertical: false,
    ...extra,
})

const createWrapper = (component: unknown, settings: Record<string, unknown>, page: string | null = 'webcam') => {
    const vuetify = createVuetify()
    const store = createStore({
        state: { socket: { protocol: 'ws' } },
        getters: { 'gui/getPanelExpand': () => () => mocks.panelExpanded.value },
    })
    return mount(component as never, {
        props: { camSettings: settings, printerUrl: null, page } as never,
        global: {
            plugins: [vuetify, store],
            mocks: { $t: (s: string) => s },
            directives: { 'observe-visibility': {} },
        },
    }) as VueWrapper
}

beforeAll(() => {
    const MockResizeObserver = class {
        observe = () => {}
        unobserve = () => {}
        disconnect = () => {}
    }
    if (!(globalThis as Record<string, unknown>).ResizeObserver) {
        ;(globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver
    }
    if (!window.matchMedia) {
        Object.defineProperty(window, 'matchMedia', {
            writable: true,
            value: vi.fn(() => ({
                matches: false,
                addListener: () => {},
                removeListener: () => {},
                addEventListener: () => {},
                dispatchEvent: () => false,
            })),
        })
    }
})

beforeEach(() => {
    mocks.panelExpanded = ref(true)
    mocks.hlsSupported = true
    mocks.hlsDestroy.mockReset()
    mocks.jmuxerDestroy.mockReset()
    mocks.jmuxerFeed.mockReset()
    MockWebSocket.instances = []
    MockPeerConnection.instances = []
    vi.stubGlobal('WebSocket', MockWebSocket)
    vi.stubGlobal('RTCPeerConnection', MockPeerConnection)
    vi.stubGlobal(
        'RTCSessionDescription',
        class {
            constructor(init: unknown) {
                Object.assign(this, init as object)
            }
        }
    )
    vi.stubGlobal('MediaStream', class {})
    Object.defineProperty(window.HTMLMediaElement.prototype, 'play', {
        configurable: true,
        writable: true,
        value: vi.fn(() => Promise.resolve()),
    })
    Object.defineProperty(window.HTMLMediaElement.prototype, 'canPlayType', {
        configurable: true,
        writable: true,
        value: vi.fn(() => ''),
    })
})

afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

describe('Hlsstreamer native playback', () => {
    it('starts native HLS playback even when the pre-fetch fails (Safari/iOS)', async () => {
        mocks.hlsSupported = false
        ;(window.HTMLMediaElement.prototype.canPlayType as ReturnType<typeof vi.fn>).mockReturnValue('maybe')
        const playSpy = window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>
        vi.stubGlobal(
            'fetch',
            vi.fn(() => Promise.reject(new Error('network error')))
        )

        const wrapper = createWrapper(Hlsstreamer, camSettings({ stream_url: 'http://cam/stream.m3u8' }))
        await flushPromises()

        const video = wrapper.find('video').element as HTMLVideoElement
        expect(video.src).toContain('http://cam/stream.m3u8')
        expect(playSpy).toHaveBeenCalled()
        wrapper.unmount()
    })

    it('ignores a native playback request that was superseded by unmount', async () => {
        mocks.hlsSupported = false
        ;(window.HTMLMediaElement.prototype.canPlayType as ReturnType<typeof vi.fn>).mockReturnValue('maybe')
        let resolveFetch: (v: unknown) => void = () => {}
        vi.stubGlobal(
            'fetch',
            vi.fn(
                () =>
                    new Promise((resolve) => {
                        resolveFetch = resolve
                    })
            )
        )

        const wrapper = createWrapper(Hlsstreamer, camSettings({ stream_url: 'http://cam/stream.m3u8' }))
        await flushPromises()
        const video = wrapper.find('video').element as HTMLVideoElement
        wrapper.unmount()
        resolveFetch({})
        await flushPromises()
        expect(video.src).toBe('')
    })
})

describe('JMuxerStream socket cleanup', () => {
    it('closes the previous websocket on restart and ignores its events', async () => {
        const wrapper = createWrapper(JMuxerStream, camSettings({ stream_url: 'ws://cam/feed' }))
        await flushPromises()
        expect(MockWebSocket.instances).toHaveLength(1)
        const first = MockWebSocket.instances[0]

        await wrapper.setProps({ camSettings: camSettings({ stream_url: 'ws://cam/feed2' }) })
        await flushPromises()
        expect(MockWebSocket.instances).toHaveLength(2)
        expect(first.close).toHaveBeenCalled()

        first.emitEvent('message', { data: new ArrayBuffer(4) })
        expect(mocks.jmuxerFeed).not.toHaveBeenCalled()

        wrapper.unmount()
        expect(MockWebSocket.instances[1].close).toHaveBeenCalled()
        expect(mocks.jmuxerDestroy).toHaveBeenCalled()
    })

    it('marks the status as error on a socket error', async () => {
        const wrapper = createWrapper(JMuxerStream, camSettings({ stream_url: 'ws://cam/feed' }))
        await flushPromises()
        MockWebSocket.instances[0].emitEvent('error', {})
        await flushPromises()
        expect(wrapper.text()).toContain('error')
        wrapper.unmount()
    })
})

describe('WebrtcMediaMTX session cleanup', () => {
    const headersOf = (map: Record<string, string>) => ({
        get: (name: string) => map[name] ?? null,
        has: (name: string) => name in map,
    })

    it('deletes the WHEP session of a stale connection attempt', async () => {
        let resolvePost: (res: unknown) => void = () => {}
        const postPending = new Promise((resolve) => (resolvePost = resolve))
        const fetchMock = vi.fn((url: string, opts?: { method?: string }) => {
            if (opts?.method === 'OPTIONS') return Promise.resolve({ status: 204, headers: headersOf({}) })
            if (opts?.method === 'POST') return postPending
            return Promise.resolve({ ok: true, status: 204 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const wrapper = createWrapper(WebrtcMediaMTX, camSettings())
        await flushPromises()
        // connection attempt is in flight (POST pending); destroying now makes it stale
        wrapper.unmount()

        resolvePost({
            status: 201,
            headers: headersOf({ ETag: 'etag-1', Location: 'http://cam/live/whep/session-1' }),
            text: async () => 'answer-sdp',
        })
        await flushPromises()

        const deleteCall = fetchMock.mock.calls.find((c) => (c[1] as { method?: string })?.method === 'DELETE')
        expect(deleteCall?.[0]).toBe('http://cam/live/whep/session-1')
    })

    it('deletes the WHEP session and closes the peer connection on unmount', async () => {
        const fetchMock = vi.fn((url: string, opts?: { method?: string }) => {
            if (opts?.method === 'OPTIONS') return Promise.resolve({ status: 204, headers: headersOf({}) })
            if (opts?.method === 'POST')
                return Promise.resolve({
                    status: 201,
                    headers: headersOf({ ETag: 'etag-1', Location: 'http://cam/live/whep/session-2' }),
                    text: async () => 'answer-sdp',
                })
            if (opts?.method === 'DELETE') return Promise.resolve({ ok: false, status: 404 })
            return Promise.resolve({ ok: true, status: 204 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const wrapper = createWrapper(WebrtcMediaMTX, camSettings())
        await flushPromises()
        await flushPromises()
        const pc = MockPeerConnection.instances[0]
        expect(pc.setRemoteDescription).toHaveBeenCalled()

        wrapper.unmount()
        expect(pc.close).toHaveBeenCalled()
        const deleteCall = fetchMock.mock.calls.find((c) => (c[1] as { method?: string })?.method === 'DELETE')
        expect(deleteCall?.[0]).toBe('http://cam/live/whep/session-2')
    })

    it('sends local ICE candidates to the WHEP session url', async () => {
        const fetchMock = vi.fn((url: string, opts?: { method?: string }) => {
            if (opts?.method === 'OPTIONS') return Promise.resolve({ status: 204, headers: headersOf({}) })
            if (opts?.method === 'POST')
                return Promise.resolve({
                    status: 201,
                    headers: headersOf({ ETag: 'etag-1', Location: 'http://cam/live/whep/session-4' }),
                    text: async () => 'answer-sdp',
                })
            return Promise.resolve({ ok: true, status: 204 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const wrapper = createWrapper(WebrtcMediaMTX, camSettings())
        await flushPromises()
        await flushPromises()

        const pc = MockPeerConnection.instances[0]
        const candidate = {
            candidate: 'candidate:1 1 udp 1 127.0.0.1 9 typ host',
            sdpMLineIndex: 0,
        } as RTCIceCandidate
        ;(pc.onicecandidate as (ev: unknown) => void)({ candidate })
        await flushPromises()

        const patchCall = fetchMock.mock.calls.find((c) => (c[1] as { method?: string })?.method === 'PATCH')
        expect(patchCall?.[0]).toBe('http://cam/live/whep/session-4')
        wrapper.unmount()
    })

    it('restarts when the ICE connection state becomes failed', async () => {
        vi.useFakeTimers()
        const fetchMock = vi.fn((url: string, opts?: { method?: string }) => {
            if (opts?.method === 'OPTIONS') return Promise.resolve({ status: 204, headers: headersOf({}) })
            if (opts?.method === 'POST')
                return Promise.resolve({
                    status: 201,
                    headers: headersOf({ ETag: 'etag-1', Location: 'http://cam/live/whep/session-3' }),
                    text: async () => 'answer-sdp',
                })
            return Promise.resolve({ ok: true, status: 204 })
        })
        vi.stubGlobal('fetch', fetchMock)

        const wrapper = createWrapper(WebrtcMediaMTX, camSettings())
        await vi.advanceTimersByTimeAsync(0)
        const optionsCalls = () =>
            fetchMock.mock.calls.filter((c) => (c[1] as { method?: string })?.method === 'OPTIONS').length
        expect(optionsCalls()).toBe(1)

        const pc = MockPeerConnection.instances[0]
        pc.iceConnectionState = 'failed'
        ;(pc.oniceconnectionstatechange as () => void)()
        await vi.advanceTimersByTimeAsync(2100)
        expect(optionsCalls()).toBe(2)
        wrapper.unmount()
    })
})

describe('WebrtcGo2rtc', () => {
    it('does not restart after unmount when the socket closes uncleanly', async () => {
        vi.useFakeTimers()
        const wrapper = createWrapper(WebrtcGo2rtc, camSettings({ stream_url: 'http://cam/api/webrtc?src=cam1' }))
        // the expand watcher fires before the video ref exists, so the first
        // start is deferred by the restart pause (2000ms)
        await vi.advanceTimersByTimeAsync(2100)
        expect(MockWebSocket.instances).toHaveLength(1)
        const ws = MockWebSocket.instances[0]

        wrapper.unmount()
        ws.emitEvent('close', { wasClean: false })
        await vi.advanceTimersByTimeAsync(5000)
        expect(MockWebSocket.instances).toHaveLength(1)
    })

    it('falls back to muted autoplay and unmutes on the mute button', async () => {
        vi.useFakeTimers()
        let userActivated = false
        const playMock = vi.fn(function (this: HTMLVideoElement) {
            if (this.muted || userActivated) return Promise.resolve()
            return Promise.reject(new DOMException('blocked', 'NotAllowedError'))
        })
        Object.defineProperty(window.HTMLMediaElement.prototype, 'play', {
            configurable: true,
            writable: true,
            value: playMock,
        })

        const wrapper = createWrapper(
            WebrtcGo2rtc,
            camSettings({ stream_url: 'http://cam/api/webrtc?src=cam1', extra_data: { enableAudio: true } })
        )
        await vi.advanceTimersByTimeAsync(2100)
        const video = wrapper.find('video').element as HTMLVideoElement
        // autoplay with sound was blocked, so playback fell back to muted
        expect(video.muted).toBe(true)

        // simulate the websocket opening and the peer connection connecting
        const ws = MockWebSocket.instances[0]
        ws.emitEvent('open', {})
        const pc = MockPeerConnection.instances[0]
        pc.connectionState = 'connected'
        pc.emitEvent('connectionstatechange')
        await flushPromises()

        const muteButton = wrapper.find('.webcamMuteButton')
        expect(muteButton.exists()).toBe(true)

        userActivated = true
        await muteButton.trigger('click')
        await vi.advanceTimersByTimeAsync(0)
        expect(video.muted).toBe(false)
        wrapper.unmount()
    })

    it('retries playback on the next user interaction after blocked autoplay', async () => {
        vi.useFakeTimers()
        let userActivated = false
        const playMock = vi.fn(function (this: HTMLVideoElement) {
            if (this.muted || userActivated) return Promise.resolve()
            return Promise.reject(new DOMException('blocked', 'NotAllowedError'))
        })
        Object.defineProperty(window.HTMLMediaElement.prototype, 'play', {
            configurable: true,
            writable: true,
            value: playMock,
        })
        const activation = { isActive: false, hasBeenActive: true }
        Object.defineProperty(navigator, 'userActivation', {
            configurable: true,
            value: activation,
        })

        const wrapper = createWrapper(
            WebrtcGo2rtc,
            camSettings({ stream_url: 'http://cam/api/webrtc?src=cam1', extra_data: { enableAudio: true } })
        )
        await vi.advanceTimersByTimeAsync(2100)
        const video = wrapper.find('video').element as HTMLVideoElement
        expect(video.muted).toBe(true)

        // a click without user activation (e.g. Escape) must not resume playback
        activation.isActive = false
        document.dispatchEvent(new Event('click'))
        await vi.advanceTimersByTimeAsync(0)
        expect(video.muted).toBe(true)

        activation.isActive = true
        userActivated = true
        document.dispatchEvent(new Event('click'))
        await vi.advanceTimersByTimeAsync(0)
        expect(video.muted).toBe(false)
        wrapper.unmount()
    })

    it('treats an aborted play request as handled (a restart replaced the stream)', async () => {
        vi.useFakeTimers()
        const playMock = vi.fn(() => Promise.reject(new DOMException('aborted', 'AbortError')))
        Object.defineProperty(window.HTMLMediaElement.prototype, 'play', {
            configurable: true,
            writable: true,
            value: playMock,
        })

        const wrapper = createWrapper(
            WebrtcGo2rtc,
            camSettings({ stream_url: 'http://cam/api/webrtc?src=cam1', extra_data: { enableAudio: true } })
        )
        await vi.advanceTimersByTimeAsync(2100)
        const video = wrapper.find('video').element as HTMLVideoElement
        // no muted fallback and no blocked state: the AbortError counts as handled
        expect(video.muted).toBe(false)
        expect(wrapper.find('.webcamPlayButton').exists()).toBe(false)
        wrapper.unmount()
    })
})
