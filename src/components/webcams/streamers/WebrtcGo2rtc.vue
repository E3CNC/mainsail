<template>
    <div class="webcamBackground" :style="wrapperStyle">
        <video
            v-show="status === 'connected'"
            ref="video"
            :style="webcamStyle"
            class="webcamImage"
            autoplay
            playsinline
            @loadedmetadata="onVideoDimensionsChange"
            @resize="onVideoDimensionsChange" />
        <v-btn
            v-if="enableAudio && status === 'connected'"
            icon
            class="webcamMuteButton"
            :title="muted ? $t('Panels.WebcamPanel.Unmute') : $t('Panels.WebcamPanel.Mute')"
            @click.stop="toggleMute">
            <v-icon>{{ muted ? mdiVolumeOff : mdiVolumeHigh }}</v-icon>
        </v-btn>
        <v-btn
            v-if="playbackBlocked && status === 'connected'"
            icon
            class="webcamPlayButton"
            :title="$t('Panels.WebcamPanel.Play')"
            @click.stop="resumePlayback">
            <v-icon size="x-large">{{ mdiPlay }}</v-icon>
        </v-btn>
        <v-row v-if="status !== 'connected'">
            <v-col class="_webcam_webrtc_output text-center d-flex flex-column justify-center align-center">
                <v-progress-circular v-if="status === 'connecting'" indeterminate color="primary" class="mb-3" />
                <span class="mt-3">{{ status }}</span>
            </v-col>
        </v-row>
    </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { useStore } from 'vuex'
import { useWebcam } from '@/composables/useWebcam'
import { mdiPlay, mdiVolumeHigh, mdiVolumeOff } from '@mdi/js'

const INTERACTION_EVENTS = ['click', 'keydown']

const props = defineProps({
    camSettings: { type: Object, required: true },
    printerUrl: { type: String, default: null },
    page: { type: String, default: null },
})

const store = useStore()
const { convertUrl, getWrapperStyle, generateTransform, updateAspectRatioFromVideo, viewport } = useWebcam()

const video = ref<HTMLVideoElement | null>(null)

let pc: RTCPeerConnection | null = null
let ws: WebSocket | null = null
const restartPause = 2000
let restartTimeout: number | null = null
let isDestroyed = false
const status = ref('connecting')
const aspectRatio = ref<number | null>(null)
const muted = ref(true)
const userMuted = ref(false)
const playbackBlocked = ref(false)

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
    // parse against a dummy base, so relative stream URLs can be manipulated with the URL API
    const parsed = new URL(props.camSettings.stream_url, 'http://dummy')

    // if the url is /api/webrtc, it has to be changed to /api/ws
    if (parsed.pathname.endsWith('/api/webrtc')) {
        parsed.pathname = parsed.pathname.slice(0, -'webrtc'.length) + 'ws'
    }
    // fallback if the "stream url" is used (like http://<host>/stream.html?src=<source>)
    else if (!parsed.pathname.endsWith('/api/ws')) {
        parsed.pathname = parsed.pathname.replace(/[^/]*$/, '') + 'api/ws'
    }

    // create media types array
    const media = ['video']
    if (enableAudio.value) media.push('audio')

    parsed.searchParams.set('media', media.join('+'))

    // output a warning, if no src is set in the url
    if (!parsed.searchParams.has('src')) {
        log('no src set in url')
    }

    // keep user-entered absolute URLs, otherwise stay relative so convertUrl can resolve the host
    const lower = props.camSettings.stream_url.toLowerCase()
    const isAbsolute = lower.startsWith('http://') || lower.startsWith('https://')
    const outputUrl = isAbsolute ? parsed.toString() : parsed.pathname + parsed.search

    const wsUrl = new URL(convertUrl(outputUrl, props.printerUrl))
    wsUrl.protocol = store.state.socket.protocol + ':'

    return wsUrl.toString()
})

const enableAudio = computed(() => {
    // the farm card overlay covers the mute button and several printers could play at once
    if (props.page === 'farm') return false

    return props.camSettings.extra_data?.enableAudio ?? false
})

const expanded = computed(() => store.getters['gui/getPanelExpand']('webcam-panel', viewport.value) ?? false)

watch(url, () => {
    terminate()
    start()
})

watch(enableAudio, () => {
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
        window.console.log(`[WebRTC go2rtc] ${msg}`, obj)
        return
    }
    window.console.log(`[WebRTC go2rtc] ${msg}`)
}

function start() {
    stop()
    if (isDestroyed || !expanded.value) return

    if (!video.value) {
        scheduleRestart()
        return
    }

    log('connecting to ' + url.value)
    status.value = 'connecting'

    const newPc = new RTCPeerConnection({
        iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    })
    pc = newPc

    const localTracks: MediaStreamTrack[] = []
    const kinds = ['video', 'audio']
    kinds.forEach((kind: string) => {
        const track = newPc.addTransceiver(kind, { direction: 'recvonly' }).receiver.track
        if (track) localTracks.push(track)
    })
    video.value.srcObject = new MediaStream(localTracks)
    playVideo()

    const newWs = new WebSocket(url.value)
    ws = newWs
    newWs.addEventListener('open', () => onWebSocketOpen(newPc, newWs))
    newWs.addEventListener('message', (ev) => onWebSocketMessage(newPc, ev))
    newWs.addEventListener('close', (ev) => onWebSocketClose(newWs, ev))
}

function onWebSocketOpen(currentPc: RTCPeerConnection, currentWs: WebSocket) {
    if (pc !== currentPc) return

    log('open')
    clearRestartTimeout()

    currentPc.addEventListener('icecandidate', (ev) => {
        if (pc !== currentPc || !ev.candidate || currentWs.readyState !== WebSocket.OPEN) return

        const msg = { type: 'webrtc/candidate', value: ev.candidate.candidate }
        currentWs.send(JSON.stringify(msg))
    })

    currentPc.addEventListener('connectionstatechange', () => {
        if (pc !== currentPc) return

        status.value = currentPc.connectionState.toString()
        log('connection state changed', status.value)

        if (['failed', 'disconnected'].includes(status.value)) {
            scheduleRestart()
        }
    })

    currentPc
        .createOffer()
        .then((offer) => currentPc.setLocalDescription(offer))
        .then(() => {
            if (pc !== currentPc || currentWs.readyState !== WebSocket.OPEN) return

            const msg = { type: 'webrtc/offer', value: currentPc.localDescription?.sdp }
            currentWs.send(JSON.stringify(msg))
        })
        .catch((err: unknown) => log('failed to create the webrtc offer', err))
}

function onWebSocketMessage(currentPc: RTCPeerConnection, ev: MessageEvent) {
    if (pc !== currentPc) return

    const msg = JSON.parse(ev.data)

    if (msg.type === 'webrtc/candidate') {
        currentPc.addIceCandidate({ candidate: msg.value, sdpMid: '0' })
    } else if (msg.type === 'webrtc/answer') {
        currentPc.setRemoteDescription({ type: 'answer', sdp: msg.value })
    }
}

function onWebSocketClose(currentWs: WebSocket, ev: CloseEvent) {
    if (ws !== currentWs) return

    log('close')
    status.value = 'disconnected'

    if (!ev.wasClean) scheduleRestart()
}

function terminate() {
    removeInteractionListeners()
    playbackBlocked.value = false

    if (pc !== null) {
        log('terminating')
        pc.close()
        pc = null
    }

    if (ws !== null) {
        ws.close()
        ws = null
    }

    if (video.value) video.value.srcObject = null
}

// stop the stream completely, without scheduling a restart
function stop() {
    clearRestartTimeout()
    terminate()
}

function clearRestartTimeout() {
    if (restartTimeout === null) return

    window.clearTimeout(restartTimeout)
    restartTimeout = null
}

function scheduleRestart() {
    if (restartTimeout !== null || isDestroyed) return

    terminate()

    restartTimeout = window.setTimeout(() => {
        restartTimeout = null
        start()
    }, restartPause)
}

async function playVideo(): Promise<void> {
    const startMuted = !enableAudio.value || userMuted.value
    playbackBlocked.value = false

    if (await tryPlay(startMuted)) return

    // the browser autoplay policy requires a user activation, retry on the next one
    addInteractionListeners()

    if (!startMuted && (await tryPlay(true))) {
        log('autoplay with sound blocked, playing muted until the next user interaction')
        return
    }

    log('autoplay blocked, waiting for user interaction')
    playbackBlocked.value = true
}

// returns false, if the browser autoplay policy blocked the playback
async function tryPlay(startMuted: boolean): Promise<boolean> {
    setMuted(startMuted)

    try {
        await video.value?.play()
        return true
    } catch (error) {
        if (!(error instanceof DOMException)) throw error
        if (error.name === 'NotAllowedError') return false
        // a restart replaced the stream before playback started, the new stream handles its own playback
        if (error.name === 'AbortError') return true

        throw error
    }
}

function setMuted(value: boolean) {
    muted.value = value
    if (video.value) video.value.muted = value
}

function toggleMute() {
    userMuted.value = !muted.value
    resumePlayback()
}

function resumePlayback() {
    removeInteractionListeners()
    playVideo()
}

function onUserInteraction() {
    // only activation triggering events lift the autoplay restriction (e.g. Escape does not)
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation
    if (activation && !activation.isActive) return

    resumePlayback()
}

function addInteractionListeners() {
    INTERACTION_EVENTS.forEach((event) => document.addEventListener(event, onUserInteraction))
}

function removeInteractionListeners() {
    INTERACTION_EVENTS.forEach((event) => document.removeEventListener(event, onUserInteraction))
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
.webcamMuteButton {
    position: absolute;
    bottom: 0;
    left: 0;
    background: rgba(0, 0, 0, 0.8);
    border-radius: 0 5px 0 0;
}

.webcamPlayButton {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    background: rgba(0, 0, 0, 0.8);
}

html.v-theme--light .webcamMuteButton,
html.v-theme--light .webcamPlayButton {
    background: rgba(255, 255, 255, 0.7);
}

._webcam_webrtc_output {
    aspect-ratio: calc(3 / 2);
}
</style>
