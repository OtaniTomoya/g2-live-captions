interface Validation {
  life: AbortSignal
  permitted: () => Promise<boolean>
  document: () => Promise<void>
}
export function checkedDispatch(validation: Validation) {
  let invalid = false
  return async function dispatch<T>(
    signal: AbortSignal,
    send: () => Promise<T>,
    guard?: { allowed: () => boolean; expiresAt: number },
  ) {
    function check() {
      validation.life.throwIfAborted()
      signal.throwIfAborted()
      if (
        invalid ||
        (guard && (!guard.allowed() || !Number.isFinite(guard.expiresAt) || Date.now() >= guard.expiresAt))
      )
        throw Error()
    }
    const verify = async (probe: () => Promise<boolean | void>) => {
      try {
        if ((await probe()) === false) throw Error()
      } catch {
        invalid = true
        throw Error()
      }
    }
    check()
    await verify(validation.permitted)
    check()
    await verify(validation.document)
    check()
    await verify(validation.permitted)
    check()
    return send()
  }
}
