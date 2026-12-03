export const svgToPng = (svg: string, scale = 2): Promise<Blob> => new Promise((resolve, reject) => {
    const image = new Image()
    const width = Number(/width="(\d+)"/.exec(svg)?.[1] ?? 0)
    const height = Number(/height="(\d+)"/.exec(svg)?.[1] ?? 0)
    image.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width = width * scale
        canvas.height = height * scale
        const context = canvas.getContext('2d')

        if (context === null) {
            reject(new Error('The browser cannot draw the image'))

            return
        }

        context.scale(scale, scale)
        context.drawImage(image, 0, 0, width, height)
        canvas.toBlob((blob) => blob === null ? reject(new Error('The image could not be created')) : resolve(blob),
            'image/png')
    }

    image.onerror = () => reject(new Error('The diagram could not be drawn'))
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
})

export const download = (blob: Blob, name: string): void => {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}
