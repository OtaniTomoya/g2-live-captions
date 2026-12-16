import { JPG } from 'image-size/types/jpg'
import { PNG } from 'image-size/types/png'
import { View } from 'image-size/types/view'

const limit = 2 * 1024 * 1024
const prefix = 'data:image/jpeg;base64,'

// Only inline JPEG data is allowed on the wire. The UI constructs it from a new canvas.
export function validPhoto(data: string) {
  if (
    typeof data !== 'string' ||
    !data.startsWith(prefix + '/9j/') ||
    data.length > prefix.length + 4 * Math.ceil(limit / 3)
  )
    return false
  const payload = data.slice(prefix.length)
  if (payload.length % 4 || /[^A-Za-z0-9+/=]/.test(payload)) return false
  try {
    const bytes = atob(payload)
    return bytes.length <= limit && bytes.endsWith('\xff\xd9')
  } catch {
    return false
  }
}

// A cancelled bitmap decode can still be allocating memory in the WebView.
let decoding = false
export async function preparePhoto(file: File, signal: AbortSignal) {
  signal.throwIfAborted()
  const codec = file.type === 'image/jpeg' ? JPG : file.type === 'image/png' ? PNG : null
  if (!codec || !file.size || file.size > 10 * 1024 * 1024) throw new Error()
  const bytes = await file.arrayBuffer()
  signal.throwIfAborted()
  const view = View.from(new Uint8Array(bytes))
  if (bytes.byteLength !== file.size || !codec.validate(view)) throw new Error()
  const { width, height } = codec.calculate(view)
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192 && width * height <= 24000000)) throw new Error()
  if (decoding) throw new Error()
  const canvas = document.createElement('canvas')
  decoding = true
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } finally {
    decoding = false
  }
  try {
    signal.throwIfAborted()
    const { width: w, height: h } = bitmap
    if (!(w === width && h === height) && !(w === height && h === width)) throw new Error()
    const scale = Math.min(1, 1600 / Math.max(w, h))
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error()
    ctx.fillStyle = 'white'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  } finally {
    bitmap.close()
  }
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
  signal.throwIfAborted()
  if (!blob || blob.type !== 'image/jpeg' || blob.size > limit) throw new Error()
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = reader.onabort = () => reject(new Error())
    reader.readAsDataURL(blob)
  })
  signal.throwIfAborted()
  if (!validPhoto(data)) throw new Error()
  return data
}
