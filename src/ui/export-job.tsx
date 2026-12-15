import { useSyncExternalStore } from 'preact/compat'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { useEnv } from './env'

type ExportJob = { token: symbol; phase: 'choose' | 'copy' | 'share' | 'prepare'; stop?: () => void }
export let exportJob: ExportJob | null = null
const changes = new EventTarget()
export function publishExport(job: ExportJob | null) {
  exportJob?.stop?.()
  exportJob = job
  changes.dispatchEvent(new Event('change'))
}
function subscribeExport(listener: () => void) {
  changes.addEventListener('change', listener)
  return () => changes.removeEventListener('change', listener)
}
export const currentExport = () => exportJob
const exportProgress = {
  prepare: 'ファイルを作成中です。',
  choose: '書き出し方法を選択中です。',
  copy: 'コピー中です。端末から応答が戻らない場合は、結果を確認してから待機を解除してください。',
  share: '共有中です。端末から応答が戻らない場合は、共有先を確認してから待機を解除してください。',
}

export function useExportRecovery() {
  const env = useEnv()
  const job = useSyncExternalStore(subscribeExport, currentExport)
  const confirming = useRef(false)
  const mounted = useRef(true)
  useLayoutEffect(
    () => () => {
      mounted.current = false
    },
    [],
  )
  const stopWaiting = async () => {
    if (!job || job !== exportJob || confirming.current) return
    confirming.current = true
    try {
      const ok = await env.overlays.confirm({
        header: '書き出しの待機を解除しますか',
        message:
          job.phase === 'prepare'
            ? 'ファイルの作成を中止します。'
            : job.phase === 'choose'
              ? '選択中の書き出しを中止します。'
              : job.phase === 'share'
                ? '端末の共有処理は止まりません。もう一度共有すると二重に共有される可能性があります。'
                : '端末のコピー処理は止まりません。遅れてコピー内容が上書きされる可能性があります。',
        confirm: '待機を解除',
        destructive: true,
      })
      if (ok && mounted.current && env.store.active() && exportJob === job) publishExport(null)
    } catch {
      if (mounted.current && env.store.active() && exportJob === job)
        env.overlays.toast('待機の解除を確認できませんでした。もう一度お試しください。', 'danger')
    } finally {
      confirming.current = false
    }
  }
  return {
    exporting: !!job,
    recovery: (
      <>
        <div role="status" aria-atomic="true">
          {job && <div class="hint">{exportProgress[job.phase]}</div>}
        </div>
        {job && (
          <ion-item>
            <ion-button data-testid="release-export" fill="clear" onClick={stopWaiting}>
              待機を解除
            </ion-button>
          </ion-item>
        )}
      </>
    ),
  }
}
