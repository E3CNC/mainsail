<template>
    <div class="webcamBackground" :style="wrapperStyle">
        <video
            ref="video"
            v-observe-visibility="visibilityChanged"
            autoplay
            muted
            :style="webcamStyle"
            class="webcamImage"
            @loadedmetadata="onVideoDimensionsChange"
            @resize="onVideoDimensionsChange" />
    </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import Hls from 'hls.js'
import { useWebcam } from '@/composables/useWebcam'

const props = defineProps({
    camSettings: { type: Object, required: true },
    printerUrl: { type: String, default: null },
})

const { convertUrl, getWrapperStyle, generateTransform, updateAspectRatioFromVideo } = useWebcam()

const video = ref<HTMLVideoElement | null>(null)
const aspectRatio = ref<number | null>(null)
const isVisible = ref(true)
let hlsInstance: Hls | null = null
let playbackRequestId = 0

const url = computed(() => convertUrl(props.camSettings?.stream_url, props.printerUrl))

const wrapperStyle = computed(() => getWrapperStyle(aspectRatio.value, props.camSettings.rotation))

const webcamStyle = computed(() => ({
    transform: generateTransform(
        props.camSettings.flip_horizontal ?? false,
        props.camSettings.flip_vertical ?? false,
        props.camSettings.rotation ?? 0,
        aspectRatio.value ?? 1
    ),
}))

function visibilityChanged(isVisibleVal: boolean) {
    isVisible.value = isVisibleVal
}

onMounted(() => {
    play()
})

function onVideoDimensionsChange() {
    aspectRatio.value = updateAspectRatioFromVideo(video.value)
}

function play() {
    if (!video.value) return

    const requestId = ++playbackRequestId

    if (Hls.isSupported()) {
        hlsInstance?.destroy()

        hlsInstance = new Hls({
            enableWorker: true,
            lowLatencyMode: true,
            maxLiveSyncPlaybackRate: 2,
            liveSyncDuration: 0.5,
            liveMaxLatencyDuration: 2,
            backBufferLength: 5,
        })
        hlsInstance.loadSource(url.value)
        hlsInstance.attachMedia(video.value)
        hlsInstance.on(Hls.Events.MANIFEST_PARSED, () => {
            video.value?.play()
        })
    } else if (video.value.canPlayType('application/vnd.apple.mpegurl')) {
        // the fetch only orders the request; load errors are reported by the video element itself,
        // so start the native playback whether the pre-fetch succeeds or fails (Safari/iOS)
        const startNativePlayback = () => {
            // ignore requests superseded by a newer play() or by destroying the component
            if (requestId !== playbackRequestId || !video.value) return

            video.value.src = url.value
            video.value.play()
        }
        fetch(url.value).then(startNativePlayback, startNativePlayback)
    }
}

onBeforeUnmount(() => {
    playbackRequestId++
    hlsInstance?.destroy()
    hlsInstance = null
})
</script>
