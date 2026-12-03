import { ref, watch } from 'vue'

export type ThemeMode = 'system' | 'light' | 'dark'

const storageKey = 'strata.theme'
const media = window.matchMedia('(prefers-color-scheme: dark)')

const readStored = (): ThemeMode => {
    try {
        const stored = window.localStorage.getItem(storageKey)

        return stored === 'light' || stored === 'dark' ? stored : 'system'
    } catch {
        return 'system'
    }
}

export const themeMode = ref<ThemeMode>(readStored())

export const darkTheme = ref(false)

const apply = () => {
    darkTheme.value = themeMode.value === 'dark' || (themeMode.value === 'system' && media.matches)
    document.documentElement.dataset.theme = darkTheme.value ? 'dark' : 'light'
}

watch(themeMode, (mode) => {
    try {
        window.localStorage.setItem(storageKey, mode)
    } catch {
        return
    } finally {
        apply()
    }
})

media.addEventListener('change', apply)
apply()

export const cycleTheme = () => {
    const order: ThemeMode[] = ['system', 'light', 'dark']

    themeMode.value = order[(order.indexOf(themeMode.value) + 1) % order.length]
}
