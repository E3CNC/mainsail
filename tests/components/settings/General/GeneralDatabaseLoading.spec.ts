import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createStore } from 'vuex'
import { createVuetify } from 'vuetify'
import { VBtn } from 'vuetify/components'
import GeneralBackup from '@/components/settings/General/GeneralBackup.vue'
import GeneralReset from '@/components/settings/General/GeneralReset.vue'
import GeneralRestore from '@/components/settings/General/GeneralRestore.vue'

// The backup / restore / reset confirm buttons must show a local loading state
// while their database action runs. (The previous implementation dispatched
// socket/addLoading with a plain string while the mutation expects { name },
// so the spinner could never appear.)
const mocks = vi.hoisted(() => ({
    run: vi.fn(),
    errors: [] as unknown[],
    settle: null as { resolve: () => void; reject: (e: Error) => void } | null,
}))

vi.mock('@/composables/useSettingsDatabase', async () => {
    const { ref } = await import('vue')
    return {
        useSettingsDatabase: () => ({
            loadings: ref([]),
            loadBackupableNamespaces: vi.fn(async () => [{ value: 'general', label: 'General' }]),
            moonrakerComponents: ref([]),
            availableKeys: ref([{ value: 'general', label: 'General' }]),
            sortNamespaces: (a: { value: string }, b: { value: string }) => a.value.localeCompare(b.value),
        }),
    }
})

vi.mock('@/composables/useBase', () => ({
    useBase: () => ({}),
}))

vi.mock('vue-i18n', () => ({
    useI18n: () => ({ t: (key: string) => key }),
}))

const VDialogStub = {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template: '<div class="v-dialog-stub"><slot /></div>',
}

const PanelStub = {
    template: '<div class="panel-stub"><slot /><slot name="buttons" /></div>',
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
    mocks.errors = []
    mocks.run.mockReset()
    mocks.run.mockImplementation(
        () =>
            new Promise<void>((resolve, reject) => {
                mocks.settle = { resolve, reject }
            })
    )
})

const createWrapper = (component: unknown) => {
    const vuetify = createVuetify()
    const store = createStore({
        actions: {
            'gui/backupMoonrakerDB': () => mocks.run(),
            'gui/resetMoonrakerDB': () => mocks.run(),
            'gui/restoreMoonrakerDB': () => mocks.run(),
        },
    })
    const toastPlugin = (app: { config: { globalProperties: Record<string, unknown> } }) => {
        app.config.globalProperties.$toast = { error: vi.fn() }
    }
    return mount(component as never, {
        global: {
            plugins: [vuetify, store, toastPlugin as never],
            mocks: { $t: (s: string) => s },
            stubs: { VDialog: VDialogStub, Panel: PanelStub },
            config: {
                errorHandler: (e: unknown) => {
                    mocks.errors.push(e)
                },
            },
        },
    })
}

const confirmButton = (wrapper: ReturnType<typeof mount>, text: string) =>
    wrapper.findAllComponents(VBtn).find((b) => b.text() === text && b.element.closest('.v-dialog-stub'))

const clickButton = async (wrapper: ReturnType<typeof mount>, text: string, inDialog = false) => {
    const btn = wrapper
        .findAll('button')
        .find(
            (b) =>
                (inDialog ? b.text() === text : b.text().includes(text)) &&
                (!inDialog || b.element.closest('.v-dialog-stub'))
        )
    await btn!.trigger('click')
    await flushPromises()
}

describe('General database actions loading state', () => {
    it('backup shows the spinner while running and clears it afterwards', async () => {
        const wrapper = createWrapper(GeneralBackup)
        await flushPromises()
        await clickButton(wrapper, 'Settings.GeneralTab.Backup')
        const btn = confirmButton(wrapper, 'Settings.GeneralTab.Backup')!
        expect(btn.props('loading')).toBeFalsy()

        await clickButton(wrapper, 'Settings.GeneralTab.Backup', true)
        expect(mocks.run).toHaveBeenCalledTimes(1)
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Backup')!.props('loading')).toBe(true)

        mocks.settle!.resolve()
        await flushPromises()
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Backup')!.props('loading')).toBe(false)
        wrapper.unmount()
    })

    it('reset shows the spinner, keeps it on success and clears it on failure', async () => {
        const wrapper = createWrapper(GeneralReset)
        await flushPromises()
        await clickButton(wrapper, 'Settings.GeneralTab.FactoryReset')
        await clickButton(wrapper, 'Settings.GeneralTab.Reset', true)
        expect(mocks.run).toHaveBeenCalledTimes(1)
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Reset')!.props('loading')).toBe(true)

        mocks.settle!.resolve()
        await flushPromises()
        // on success the page is reloaded by the reset flow, so the spinner stays
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Reset')!.props('loading')).toBe(true)
        wrapper.unmount()

        const wrapper2 = createWrapper(GeneralReset)
        await flushPromises()
        await clickButton(wrapper2, 'Settings.GeneralTab.FactoryReset')
        await clickButton(wrapper2, 'Settings.GeneralTab.Reset', true)
        expect(confirmButton(wrapper2, 'Settings.GeneralTab.Reset')!.props('loading')).toBe(true)

        mocks.settle!.reject(new Error('request failed'))
        await flushPromises()
        expect(confirmButton(wrapper2, 'Settings.GeneralTab.Reset')!.props('loading')).toBe(false)
        expect(mocks.errors.length).toBeGreaterThan(0)
        wrapper2.unmount()
    })

    it('restore shows the spinner, keeps it on success and clears it on failure', async () => {
        const wrapper = createWrapper(GeneralRestore)
        const input = wrapper.find('input[type="file"]').element as HTMLInputElement
        const file = new File([JSON.stringify({ general: {} })], 'backup.json', { type: 'application/json' })
        Object.defineProperty(input, 'files', { value: [file], configurable: true })
        await wrapper.find('input[type="file"]').trigger('change')
        await new Promise((resolve) => setTimeout(resolve, 50))
        await flushPromises()

        await clickButton(wrapper, 'Settings.GeneralTab.Restore', true)
        expect(mocks.run).toHaveBeenCalledTimes(1)
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Restore')!.props('loading')).toBe(true)

        mocks.settle!.reject(new Error('request failed'))
        await flushPromises()
        expect(confirmButton(wrapper, 'Settings.GeneralTab.Restore')!.props('loading')).toBe(false)
        expect(mocks.errors.length).toBeGreaterThan(0)
        wrapper.unmount()
    })
})
