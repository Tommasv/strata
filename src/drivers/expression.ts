import { InvalidRequestError } from './errors.js'

export const checkedExpression = (value: unknown, what: string): string => {
    const expression = String(value ?? '').trim()

    if (expression === '' || expression.length > 4000) {
        throw new InvalidRequestError(`Enter the ${what}`)
    }

    let depth = 0
    let quote: string | null = null

    for (let index = 0; index < expression.length; index++) {
        const char = expression[index]

        if (quote !== null) {
            if (char === '\\' && quote !== '"') {
                index++
            } else if (char === quote) {
                quote = null
            }

            continue
        }

        if (char === '\'' || char === '"' || char === '`') {
            quote = char
        } else if (char === '(') {
            depth++
        } else if (char === ')') {
            depth--
        } else if (char === ';' || (char === '-' && expression[index + 1] === '-') || (char === '/'
            && expression[index + 1] === '*')) {
            throw new InvalidRequestError(`The ${what} must be one expression without ; or comments`)
        }

        if (depth < 0) {
            break
        }
    }

    if (depth !== 0 || quote !== null) {
        throw new InvalidRequestError(`The ${what} has unbalanced parentheses or quotes`)
    }

    return expression
}
