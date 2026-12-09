import js from '@eslint/js'
import stylistic from '@stylistic/eslint-plugin'
import vue from 'eslint-plugin-vue'
import tseslint from 'typescript-eslint'

const unaryOps = ['error', {
    words: true,
    nonwords: false,
    overrides: {
        '!': true,
    },
}]

const styleRules = {
    curly: ['error', 'all'],
    '@stylistic/space-unary-ops': unaryOps,
    '@stylistic/padding-line-between-statements': [
        'error',
        {
            blankLine: 'always',
            prev: '*',
            next: ['if', 'return', 'for', 'while', 'switch', 'try'],
        },
        {
            blankLine: 'always',
            prev: 'block-like',
            next: '*',
        },
    ],
    '@stylistic/object-curly-newline': [
        'error',
        {
            ObjectExpression: {
                minProperties: 1,
            },
            ObjectPattern: {
                consistent: true,
            },
            ImportDeclaration: {
                consistent: true,
            },
            ExportDeclaration: {
                consistent: true,
            },
            TSTypeLiteral: {
                minProperties: 1,
            },
            TSInterfaceBody: {
                minProperties: 1,
            },
        },
    ],
    '@stylistic/object-property-newline': 'error',
    '@stylistic/member-delimiter-style': [
        'error',
        {
            multiline: {
                delimiter: 'none',
            },
            singleline: {
                delimiter: 'semi',
                requireLast: false,
            },
        },
    ],
    '@stylistic/indent': ['error', 4, {
        SwitchCase: 1,
    }],
    '@stylistic/no-trailing-spaces': 'error',
    '@stylistic/comma-dangle': ['error', 'always-multiline'],
    '@stylistic/max-len': ['error', {
        code: 120,
        ignoreUrls: true,
        ignoreStrings: false,
    }],
    '@stylistic/semi': ['error', 'never'],
    '@stylistic/quotes': ['error', 'single', {
        avoidEscape: true,
    }],
}

export default tseslint.config(
    {
        ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'data/**'],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    ...vue.configs['flat/recommended'],
    {
        files: ['**/*.vue'],
        languageOptions: {
            parserOptions: {
                parser: tseslint.parser,
            },
        },
    },
    {
        files: ['**/*.{ts,vue,js,mjs}'],
        plugins: {
            '@stylistic': stylistic,
        },
        rules: {
            ...styleRules,
            'vue/space-unary-ops': unaryOps,
            'vue/html-indent': ['error', 4],
            'vue/max-attributes-per-line': 'off',
            'vue/singleline-html-element-content-newline': 'off',
            'vue/multi-word-component-names': 'off',
        },
    },
    {
        files: ['docs/screenshots/*.mjs'],
        languageOptions: {
            globals: {
                console: 'readonly',
                document: 'readonly',
                fetch: 'readonly',
            },
        },
    },
    {
        files: ['ui/**/*.{ts,vue}'],
        languageOptions: {
            globals: {
                window: 'readonly',
                document: 'readonly',
                fetch: 'readonly',
                EventSource: 'readonly',
                URLSearchParams: 'readonly',
                URL: 'readonly',
                Blob: 'readonly',
                File: 'readonly',
                Event: 'readonly',
                HTMLInputElement: 'readonly',
                HTMLDivElement: 'readonly',
                HTMLElement: 'readonly',
                HTMLButtonElement: 'readonly',
                HTMLSelectElement: 'readonly',
                KeyboardEvent: 'readonly',
                DragEvent: 'readonly',
                MouseEvent: 'readonly',
                TouchEvent: 'readonly',
                ResizeObserver: 'readonly',
                crypto: 'readonly',
                XMLHttpRequest: 'readonly',
                setTimeout: 'readonly',
                clearTimeout: 'readonly',
                RequestInit: 'readonly',
                navigator: 'readonly',
                setInterval: 'readonly',
                clearInterval: 'readonly',
                AbortController: 'readonly',
                TextDecoderStream: 'readonly',
                console: 'readonly',
            },
        },
    },
)
