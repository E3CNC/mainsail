import router from '@/plugins/router'
import { getSocket, $toast } from '@/store/runtime'
import { ActionContext, ActionTree } from 'vuex'
import { ServerState, ServerStateEvent, ServerStateServiceState } from '@/store/server/types'
import { camelize, formatConsoleMessage } from '@/plugins/helpers'
import { RootState } from '@/store/types'
import { initableServerComponents } from '@/store/variables'

interface ServerDatabaseListPayload {
    namespaces?: string[]
}

interface ServerInfoPayload {
    plugins?: unknown
    failed_plugins?: unknown
    components?: string[]
    registered_directories?: string[]
    [key: string]: unknown
}

interface ServerProcStatsPayload {
    throttled_state: ServerState['throttled_state'] | null
    system_uptime: number
}

interface ServerUpdateProcStatsPayload {
    cpu_temp?: ServerState['cpu_temp']
    moonraker_stats?: ServerState['moonraker_stats']
    network?: ServerState['network_stats']
    system_cpu_usage?: ServerState['system_cpu_usage']
}

interface ServerKlippyConnectedPayload {
    klippy_connected: boolean
    klippy_state: string
}

interface ServerDataPayload {
    requestParams?: unknown
    [key: string]: unknown
}

interface ServerGcodeStorePayload {
    gcode_store: ServerStateEvent[]
}

interface ServerAddRootDirectoryPayload {
    item: {
        root: string
    }
}

interface ServerConsoleEventPayload {
    type?: string
    message?: string
    result?: string
    error?: {
        message: string
    }
    [key: string]: unknown
}

interface ServerServiceStateChangedPayload {
    [name: string]: ServerStateServiceState
}

export const actions: ActionTree<ServerState, RootState> = {
    reset({ commit, dispatch }: ActionContext<ServerState, RootState>) {
        dispatch('stopKlippyConnectedInterval')
        dispatch('stopKlippyStateInterval')

        commit('reset')
        dispatch('power/reset')
    },

    async init({ commit, dispatch, rootState }: ActionContext<ServerState, RootState>) {
        window.console.debug('init Server')

        // identify client
        try {
            const connection = await getSocket().emitAndWait('server.connection.identify', {
                client_name: 'mainsail',
                version: rootState.packageVersion,
                type: 'web',
                url: 'https://github.com/mainsail-crew/mainsail',
            })
            commit('setConnectionId', connection.connection_id)
        } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e)
            if (message === 'Unauthorized') {
                this.dispatch('socket/setConnectionFailed', message)
            }

            window.console.error('Error while identifying client: ' + message)
            return
        }

        dispatch('socket/addInitModule', 'server/info', { root: true })
        dispatch('socket/addInitModule', 'server/config', { root: true })
        dispatch('socket/addInitModule', 'server/systemInfo', { root: true })
        dispatch('socket/addInitModule', 'server/procStats', { root: true })
        dispatch('socket/addInitModule', 'server/databaseList', { root: true })

        getSocket().emit('server.info', {}, { action: 'server/initServerInfo' })
        getSocket().emit('server.config', {}, { action: 'server/initServerConfig' })
        getSocket().emit('machine.system_info', {}, { action: 'server/initSystemInfo' })
        getSocket().emit('machine.proc_stats', {}, { action: 'server/initProcStats' })
        getSocket().emit('server.database.list', { root: 'config' }, { action: 'server/checkDatabases' })

        await dispatch('socket/removeInitModule', 'server', { root: true })
    },

    checkDatabases({ dispatch, commit }: ActionContext<ServerState, RootState>, payload: ServerDatabaseListPayload) {
        if (payload.namespaces?.includes('mainsail')) {
            dispatch('socket/addInitModule', 'gui/init', { root: true })
            dispatch('gui/init', null, { root: true })
        } else dispatch('gui/initDb', null, { root: true })
        if (payload.namespaces?.includes('maintenance')) {
            dispatch('socket/addInitModule', 'gui/maintenance/init', { root: true })
            dispatch('gui/maintenance/init', null, { root: true })
        } else dispatch('gui/maintenance/initDb', null, { root: true })

        // init webcams
        dispatch('socket/addInitModule', 'gui/webcam/init', { root: true })
        dispatch('gui/webcams/init', null, { root: true })

        commit('saveDbNamespaces', payload.namespaces)

        getSocket().emit('server.info', {}, { action: 'server/checkKlippyConnected' })
        dispatch('socket/removeInitModule', 'server/databaseList', { root: true })
    },

    initServerInfo({ dispatch, commit }: ActionContext<ServerState, RootState>, payload: ServerInfoPayload) {
        // delete old plugin entries
        if ('plugins' in payload) delete payload.plugins
        if ('failed_plugins' in payload) delete payload.failed_plugins

        if (payload.components?.length) {
            for (let component of payload.components) {
                component = camelize(component)
                if (initableServerComponents.includes(component)) {
                    window.console.debug('init server component: ' + component)
                    dispatch('socket/addInitModule', 'server/' + component + '/init', { root: true })
                    dispatch('server/' + component + '/init', {}, { root: true })
                }
            }
        }

        if (payload.registered_directories?.length) {
            dispatch('files/initRootDirs', payload.registered_directories, { root: true })
        }

        commit('setData', payload)
        dispatch('socket/removeInitModule', 'server/info', { root: true })
    },

    initServerConfig({ commit, dispatch }: ActionContext<ServerState, RootState>, payload: ServerState['config']) {
        commit('setConfig', payload)
        dispatch('socket/removeInitModule', 'server/config', { root: true })
    },

    initSystemInfo(
        { commit, dispatch }: ActionContext<ServerState, RootState>,
        payload: { system_info: ServerState['system_info'] }
    ) {
        commit('setSystemInfo', payload.system_info)
        dispatch('socket/removeInitModule', 'server/systemInfo', { root: true })
    },

    initProcStats({ commit, dispatch }: ActionContext<ServerState, RootState>, payload: ServerProcStatsPayload) {
        if (payload.throttled_state !== null) {
            commit('setThrottledState', payload.throttled_state)
        }

        if (payload.system_uptime) {
            const system_boot_at = new Date(new Date().getTime() - payload.system_uptime * 1000)
            commit('setSystemBootAt', system_boot_at)
        }

        dispatch('socket/removeInitModule', 'server/procStats', { root: true })
    },

    updateProcStats({ commit }: ActionContext<ServerState, RootState>, payload: ServerUpdateProcStatsPayload) {
        if ('cpu_temp' in payload) commit('setCpuTemp', payload.cpu_temp)
        if ('moonraker_stats' in payload) commit('setMoonrakerStats', payload.moonraker_stats)
        if ('network' in payload) commit('setNetworkStats', payload.network)
        if ('system_cpu_usage' in payload) commit('setCpuStats', payload.system_cpu_usage)
    },

    setKlippyReady({ dispatch }: ActionContext<ServerState, RootState>) {
        dispatch('stopKlippyConnectedInterval')
        dispatch('stopKlippyStateInterval')
        dispatch('printer/reset', null, { root: true })
        dispatch('printer/init', null, { root: true })
    },

    setKlippyDisconnected({ commit, dispatch }: ActionContext<ServerState, RootState>) {
        commit('setKlippyDisconnected', null)
        dispatch('stopKlippyStateInterval')
        dispatch('startKlippyConnectedInterval')
    },

    setKlippyShutdown({ commit, dispatch }: ActionContext<ServerState, RootState>) {
        commit('setKlippyShutdown', null)
        dispatch('stopKlippyStateInterval')
        dispatch('startKlippyConnectedInterval')
    },

    startKlippyConnectedInterval({ commit, state }: ActionContext<ServerState, RootState>) {
        if (state.klippy_connected_timer) return

        const timer = setInterval(() => {
            getSocket().emit('server.info', {}, { action: 'server/checkKlippyConnected' })
        }, 2000)
        commit('setKlippyConnectedTimer', timer)
    },

    stopKlippyConnectedInterval({ commit, state }: ActionContext<ServerState, RootState>) {
        if (state.klippy_connected_timer === null) return

        clearInterval(state.klippy_connected_timer)
        commit('setKlippyConnectedTimer', null)
    },

    checkKlippyConnected(
        { commit, dispatch }: ActionContext<ServerState, RootState>,
        payload: ServerKlippyConnectedPayload
    ) {
        if (!payload.klippy_connected) {
            dispatch('startKlippyConnectedInterval')

            return
        }

        dispatch('stopKlippyConnectedInterval')
        commit('setKlippyConnected')
        dispatch('printer/initGcodes', null, { root: true })

        // Moonraker can report Klippy as connected (with state 'ready') before it has
        // registered the Klippy endpoints. Trusting that state here would init the
        // printer against endpoints that answer 'Method not found' (-32601) and stall
        // the initialization, so verify the state with printer.info instead: its
        // response drives checkKlippyState, a -32601 response is only logged by the
        // socket client and the state interval keeps polling until the endpoints
        // are registered.
        commit('setKlippyState', payload.klippy_state)
        commit('setKlippyMessage', null)
        dispatch('startKlippyStateInterval')
        getSocket().emit('printer.info', {}, { action: 'server/checkKlippyState' })
    },

    startKlippyStateInterval({ commit, state }: ActionContext<ServerState, RootState>) {
        if (state.klippy_state_timer) return

        const timer = setInterval(() => {
            getSocket().emit('printer.info', {}, { action: 'server/checkKlippyState' })
        }, 2000)
        commit('setKlippyStateTimer', timer)
    },

    stopKlippyStateInterval({ commit, state }: ActionContext<ServerState, RootState>) {
        if (state.klippy_state_timer === null) return

        clearInterval(state.klippy_state_timer)
        commit('setKlippyStateTimer', null)
    },

    checkKlippyState(
        { commit, dispatch }: ActionContext<ServerState, RootState>,
        payload: { state: string; state_message: string | null }
    ) {
        commit('setKlippyState', payload.state)
        commit('setKlippyMessage', payload.state_message)

        if (payload.state !== 'ready') {
            dispatch('startKlippyStateInterval')
            return
        }

        dispatch('stopKlippyConnectedInterval')
        dispatch('stopKlippyStateInterval')
        dispatch('printer/init', null, { root: true })
    },

    getData({ commit }: ActionContext<ServerState, RootState>, payload: ServerDataPayload) {
        commit('setData', payload)
    },

    getGcodeStore(
        { commit, dispatch, rootGetters }: ActionContext<ServerState, RootState>,
        payload: ServerGcodeStorePayload
    ) {
        commit('clearGcodeStore')

        let events: ServerStateEvent[] = payload.gcode_store
        const filters = rootGetters['gui/console/getConsolefilterRules']
        filters.forEach((filter: string) => {
            try {
                const regex = new RegExp(filter)
                events = events.filter((event) => !regex.test(event.message))
            } catch {
                window.console.error("Custom console filter '" + filter + "' doesn't work")
            }
        })

        const cleared_since = rootGetters['gui/console/getConsoleClearedSince']

        events = events.filter((event) => {
            if (!cleared_since) {
                return true
            }

            if (event.time && event.time * 1000 < cleared_since) {
                return false
            }

            return !(event.date && new Date(event.date).valueOf() < cleared_since)
        })

        commit('setGcodeStore', events)
        dispatch('socket/removeInitModule', 'server/gcode_store', { root: true })
    },

    addRootDirectory({ commit, state }: ActionContext<ServerState, RootState>, data: ServerAddRootDirectoryPayload) {
        if (!state.registered_directories.includes(data.item.root)) {
            commit('addRootDirectory', { name: data.item.root })
        }
    },

    addEvent({ commit, rootGetters }: ActionContext<ServerState, RootState>, payload: ServerConsoleEventPayload) {
        let message: string = payload as unknown as string
        let type = 'response'

        if (typeof payload === 'object' && 'type' in payload) type = payload.type as string

        if ('message' in payload) message = payload.message as string
        else if ('result' in payload) message = payload.result as string
        else if ('error' in payload) message = payload.error!.message

        let formatMessage = formatConsoleMessage(message)
        if (type === 'response') {
            if (message.startsWith('// action:')) type = 'action'
            else if (message.startsWith('// debug:')) type = 'debug'
        }

        const filters = rootGetters['gui/console/getConsolefilterRules']
        let boolImport = true
        filters.every((filter: string) => {
            try {
                const regex = new RegExp(filter)
                if (regex.test(formatMessage)) boolImport = false
            } catch {
                window.console.error("Custom console filter '" + filter + "' doesn't work!")
            }

            return boolImport
        })

        if (boolImport) {
            if (payload.type === 'command') formatMessage = '<a class="command text--blue">' + formatMessage + '</a>'

            commit('addEvent', {
                date: new Date(),
                message: message,
                formatMessage: formatMessage,
                type: type,
            })

            if (
                ['error', 'response'].includes(type) &&
                !['/', '/console'].includes(router.currentRoute.value.path) &&
                message.startsWith('!! ')
            ) {
                $toast.error(formatMessage)
            }
        }
    },

    serviceStateChanged({ commit }: ActionContext<ServerState, RootState>, payload: ServerServiceStateChangedPayload) {
        commit('updateServiceState', payload)
    },

    addFailedInitComponent({ commit }: ActionContext<ServerState, RootState>, payload: string) {
        commit('removeComponent', payload)
        commit('addFailedInitComponent', payload)
    },
}
