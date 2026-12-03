import { reactive } from 'vue'

export type ConfirmRequest = {
    title: string
    message: string
    action: string
    code?: string
    expected?: string | null
}

type Pending = Required<ConfirmRequest> & {
    resolve: (answer: string | null) => void
}

export const confirmation = reactive<{
    pending: Pending | null
}>({
    pending: null,
})

export const askConfirmation = (request: ConfirmRequest): Promise<string | null> => new Promise((resolve) => {
    confirmation.pending = {
        code: '',
        expected: null,
        ...request,
        resolve: (answer) => {
            confirmation.pending = null
            resolve(answer)
        },
    }
})
