<template>
    <div class="webcamBackground" :style="wrapperStyle">
        <video
            v-show="status === 'connected'"
            ref="video"
            :style="webcamStyle"
            class="webcamImage"
            autoplay
            playsinline
            muted
            @loadedmetadata="onVideoDimensionsChange"
            @resize="onVideoDimensionsChange" />
        <v-row v-if="status !== 'connected'">
            <v-col class="_webcam_webrtc_output text-center d-flex flex-column justify-center align-center">
                <v-progress-circular v-if="status === 'connecting'" indeterminate color="primary" class="mb-3" />
                <span class="mt-3">{{ capitalize(status) }}</span>
            </v-col>
        </v-row>
    </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { useStore } from 'vuex'
import { useWebcam } from '@/composables/useWebcam'
import { capitalize } from '@/plugins/helpers'

interface OfferData {
    iceUfrag: string
    icePwd: string
    medias: string[]
}

interface RTCIceServerWithCredentialType extends RTCIceServer {
    credentialType?: string
}

const props = defineProps({
    camSettings: { type: Object, required: true },
    printerUrl: { type: String, default: null },
    page: { type: String, default: null },
})

const store = useStore()
const { convertUrl, getWrapperStyle, generateTransform, updateAspectRatioFromVideo, viewport } = useWebcam()

const video = ref<HTMLVideoElement | null>(null)

let pc: RTCPeerConnection | null = null
let restartTimeout: ReturnType<typeof setTimeout> | null = null
const status = ref('connecting')
let eTag: string | null = null
let sessionUrl: string | null = null
let queuedCandidates: RTCIceCandidate[] = []
// incremented on every terminate, so pending async steps of an old connection attempt can detect that they are stale
let connectionId = 0
let isDestroyed = false
const offerData: OfferData = { iceUfrag: '', icePwd: '', medias: [] }
const RESTART_PAUSE = 2000
const aspectRatio = ref<number | null>(null)

const wrapperStyle = computed(() => getWrapperStyle(aspectRatio.value, props.camSettings.rotation))

const webcamStyle = computed(() => ({
    transform: generateTransform(
        props.camSettings.flip_horizontal ?? false,
        props.camSettings.flip_vertical ?? false,
        props.camSettings.rotation ?? 0,
        aspectRatio.value ?? 1
    ),
}))

const url = computed(() => {
    let baseUrl = props.camSettings.stream_url
    if (!baseUrl.endsWith('/')) baseUrl += '/'
    baseUrl += 'whep'
    return convertUrl(baseUrl, props.printerUrl)
})

const expanded = computed(() => {
    if (props.page !== 'dashboard') return true
    return store.getters['gui/getPanelExpand']('webcam-panel', viewport.value) ?? false
})

watch(url, () => {
    terminate()
    start()
})

watch(
    expanded,
    (newExpanded) => {
        if (!newExpanded) {
            stop()
            return
        }
        start()
    },
    { immediate: true }
)

function log(msg: string, obj?: unknown) {
    if (obj) {
        window.console.log(`[WebRTC mediamtx] ${msg}`, obj)
        return
    }
    window.console.log(`[WebRTC mediamtx] ${msg}`)
}

function unquoteCredential(v: string) {
    return JSON.parse(`"${v}"`)
}

function linkToIceServers(links: string | null): RTCIceServer[] {
    if (links === null) return []

    return links.split(', ').map((link) => {
        const m = link.match(
            /^<(.+?)>; rel="ice-server"(; username="(.*?)"; credential="(.*?)"; credential-type="password")?/i
        )

        if (m === null) return { urls: '' }

        const ret: RTCIceServerWithCredentialType = { urls: [m[1]] }

        if (m.length > 3) {
            ret.username = unquoteCredential(m[3])
            ret.credential = unquoteCredential(m[4])
            ret.credentialType = 'password'
        }

        return ret
    })
}

function parseOffer(offer: string) {
    const ret: OfferData = { iceUfrag: '', icePwd: '', medias: [] }

    for (const line of offer.split('\r\n')) {
        if (line.startsWith('m=')) {
            ret.medias.push(line.slice('m='.length))
        } else if (ret.iceUfrag === '' && line.startsWith('a=ice-ufrag:')) {
            ret.iceUfrag = line.slice('a=ice-ufrag:'.length)
        } else if (ret.icePwd === '' && line.startsWith('a=ice-pwd:')) {
            ret.icePwd = line.slice('a=ice-pwd:'.length)
        }
    }

    return ret
}

function generateSdpFragment(offerData: OfferData, candidates: RTCIceCandidate[]) {
    const candidatesByMedia: Record<number, RTCIceCandidate[]> = {}
    for (const candidate of candidates) {
        const mid = candidate.sdpMLineIndex
        if (mid === null) continue

        if (!(mid in candidatesByMedia)) candidatesByMedia[mid] = []
        candidatesByMedia[mid].push(candidate)
    }

    let frag = 'a=ice-ufrag:' + offerData.iceUfrag + '\r\n' + 'a=ice-pwd:' + offerData.icePwd + '\r\n'
    let mid = 0

    for (const media of offerData.medias) {
        if (candidatesByMedia[mid] !== undefined) {
            frag += 'm=' + media + '\r\n' + 'a=mid:' + mid + '\r\n'

            for (const candidate of candidatesByMedia[mid]) {
                frag += 'a=' + candidate.candidate + '\r\n'
            }
        }

        mid++
    }

    return frag
}

async function start() {
    clearRestartTimeout()
    terminate()
    if (isDestroyed || !expanded.value) return

    const currentConnectionId = connectionId
    const currentUrl = url.value

    log('requesting ICE servers from ' + currentUrl)

    try {
        const res = await fetch(currentUrl, { method: 'OPTIONS' })
        if (currentConnectionId !== connectionId) return

        if (res.status !== 204) {
            log('error: Received bad status code:', res.status)
            scheduleRestart()
            return
        }

        await onIceServers(res, currentUrl, currentConnectionId)
    } catch (err: unknown) {
        if (currentConnectionId !== connectionId) return

        const message = err instanceof Error ? err.message : String(err ?? 'unknown error')
        log('error: ' + message)
        scheduleRestart()
    }
}

async function onIceServers(res: Response, currentUrl: string, currentConnectionId: number) {
    const iceServers = linkToIceServers(res.headers.get('Link'))
    log('ice servers:', iceServers)

    const newPc = new RTCPeerConnection({
        iceServers,
        sdpSemantics: 'unified-plan',
    } as RTCConfiguration & { sdpSemantics?: string })
    pc = newPc

    const direction = 'sendrecv'
    newPc.addTransceiver('video', { direction })
    newPc.addTransceiver('audio', { direction })

    newPc.onicecandidate = (evt: RTCPeerConnectionIceEvent) => onLocalCandidate(evt, currentConnectionId)
    newPc.oniceconnectionstatechange = () => onConnectionState(newPc)

    newPc.ontrack = (evt) => {
        if (pc !== newPc) return

        log('new track:', evt.track.kind)
        if (video.value) {
            video.value.srcObject = evt.streams[0]
        }
    }

    const offer = await newPc.createOffer()
    if (currentConnectionId !== connectionId) return

    await onLocalOffer(newPc, offer, currentUrl, currentConnectionId)
}

async function onLocalOffer(
    currentPc: RTCPeerConnection,
    offer: RTCSessionDescriptionInit,
    currentUrl: string,
    currentConnectionId: number
) {
    try {
        const res = await fetch(currentUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/sdp' },
            body: offer.sdp,
        })

        const location = res.headers.get('Location') ?? ''
        const newSessionUrl =
            location !== '' ? `${currentUrl}/${location.substring(location.lastIndexOf('/') + 1)}` : null

        // this connection attempt is outdated, remove the session which was just created on the server
        if (currentConnectionId !== connectionId) {
            if (res.status === 201 && newSessionUrl !== null) deleteSession(newSessionUrl)
            return
        }

        if (res.status !== 201) {
            log('error: Received bad status code:', res.status)
            scheduleRestart()
            return
        }

        sessionUrl = newSessionUrl
        eTag = res.headers.get('ETag')

        // fallback for MediaMTX v1.0.x with broken ETag header
        if (res.headers.has('E-Tag')) eTag = res.headers.get('E-Tag')

        Object.assign(offerData, parseOffer(offer.sdp ?? ''))
        await currentPc.setLocalDescription(offer)
        if (currentConnectionId !== connectionId) return

        const sdp = await res.text()
        if (currentConnectionId !== connectionId) return

        await onRemoteAnswer(currentPc, new RTCSessionDescription({ type: 'answer', sdp }), currentConnectionId)
    } catch (err: unknown) {
        if (currentConnectionId !== connectionId) return

        const message = err instanceof Error ? err.message : String(err ?? 'unknown error')
        log(message)
        scheduleRestart()
    }
}

async function onRemoteAnswer(
    currentPc: RTCPeerConnection,
    answer: RTCSessionDescription,
    currentConnectionId: number
) {
    if (restartTimeout !== null) return

    try {
        await currentPc.setRemoteDescription(answer)
    } catch (err: unknown) {
        if (currentConnectionId !== connectionId) return

        const message = err instanceof Error ? err.message : String(err)
        log(message)
        scheduleRestart()
        return
    }

    if (currentConnectionId !== connectionId) return

    if (queuedCandidates.length !== 0) {
        sendLocalCandidates(queuedCandidates, currentConnectionId)
        queuedCandidates = []
    }
}

function onConnectionState(currentPc: RTCPeerConnection) {
    if (pc !== currentPc || restartTimeout !== null) return

    status.value = currentPc.iceConnectionState ?? ''
    log('peer connection state:', status.value)

    if (['disconnected', 'failed'].includes(status.value)) scheduleRestart()
}

function onLocalCandidate(evt: RTCPeerConnectionIceEvent, currentConnectionId: number) {
    if (restartTimeout !== null) return

    if (evt.candidate !== null) {
        if (eTag === '') {
            queuedCandidates.push(evt.candidate)
            return
        }

        sendLocalCandidates([evt.candidate], currentConnectionId)
    }
}

async function sendLocalCandidates(candidates: RTCIceCandidate[], currentConnectionId: number) {
    if (sessionUrl === null) {
        log('Session-URL is null')
        scheduleRestart()
        return
    }

    const candidateUrl = sessionUrl
    try {
        const res = await fetch(candidateUrl, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/trickle-ice-sdpfrag',
                'If-Match': eTag,
            } as HeadersInit,
            body: generateSdpFragment(offerData, candidates),
        })

        if (res.status === 204) return

        if (res.status === 404) {
            log('stream not found')
            scheduleRestart()
            return
        }

        log(`bad status code ${res.status}`)
        scheduleRestart()
    } catch (err: unknown) {
        if (currentConnectionId !== connectionId) return

        const message = err instanceof Error ? err.message : String(err)
        log(message)
        scheduleRestart()
    }
}

// remove the WHEP session on the server, so it doesn't stay open until it times out
function deleteSession(targetSessionUrl: string) {
    fetch(targetSessionUrl, { method: 'DELETE' })
        .then((res) => {
            if (!res.ok) log(`failed to delete WHEP session: bad status code ${res.status}`)
        })
        .catch((err: unknown) => log('failed to delete WHEP session', err))
}

// close the current connection and invalidate all pending async steps of it
function terminate() {
    connectionId++

    if (pc !== null) {
        log('terminating')
        pc.onicecandidate = null
        pc.oniceconnectionstatechange = null
        pc.ontrack = null
        pc.close()
        pc = null
    }

    if (sessionUrl !== null) {
        deleteSession(sessionUrl)
        sessionUrl = null
    }

    if (video.value) video.value.srcObject = null

    eTag = null
    queuedCandidates = []
}

// stop the stream completely, without scheduling a restart
function stop() {
    clearRestartTimeout()
    terminate()
}

function clearRestartTimeout() {
    if (restartTimeout === null) return

    clearTimeout(restartTimeout)
    restartTimeout = null
}

function scheduleRestart() {
    if (restartTimeout !== null || isDestroyed) return

    terminate()

    restartTimeout = setTimeout(() => {
        log('scheduling restart')
        restartTimeout = null
        start()
    }, RESTART_PAUSE)

    eTag = ''
    queuedCandidates = []
}

function onVideoDimensionsChange() {
    aspectRatio.value = updateAspectRatioFromVideo(video.value)
}

onBeforeUnmount(() => {
    isDestroyed = true
    stop()
})
</script>

<style scoped>
._webcam_webrtc_output {
    aspect-ratio: calc(3 / 2);
}
</style>
