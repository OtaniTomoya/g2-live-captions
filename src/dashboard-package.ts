import type { Plugin } from 'vite'

export const briefKey = 'g2DashboardBrief'
export const versionKey = 'g2DashboardFormat'
function view(width: number) {
  return {
    containerTotalNum: 2,
    imageObject: [],
    textObject: [
      {
        containerID: 1,
        containerName: 'brief',
        xPosition: 16,
        yPosition: 12,
        width: width - 32,
        height: 224,
        content: '',
      },
      {
        containerID: 2,
        containerName: 'notice',
        xPosition: 16,
        yPosition: 240,
        width: width - 32,
        height: 28,
        content: '',
      },
    ],
  }
}
export function widgetFiles(origin: string) {
  const endpoint = origin + '/dashboard'
  const manifest = {
    layout: 'layout.json',
    config: {
      brief: { type: 'string', source: { localStorage: briefKey }, required: true },
      format: { type: 'string', source: { localStorage: versionKey }, required: true, enum: ['1'] },
    },
    data: {
      interval: 60,
      endpoint,
      request: { method: 'POST', body: { format: { from: 'config.format' } } },
      responseMap: { notice: '$.notice' },
    },
    defaultData: { config: { brief: '表示なし', format: '1' }, response: { notice: '設定で更新' } },
    bindings: { brief: { from: 'config.brief' }, notice: { from: 'data.notice' } },
  }
  return { 'widget/manifest.json': manifest, 'widget/layout.json': { card: view(352), expanded: view(576) } }
}
export function widgetPackage(site: string | undefined, count: number): Plugin {
  if (count && !site) throw Error('Dashboard の専用接続先を確認してください')
  return {
    name: 'dashboard-package',
    generateBundle() {
      if (!site) return
      for (const [fileName, data] of Object.entries(widgetFiles(site)))
        this.emitFile({ type: 'asset', fileName, source: JSON.stringify(data) })
    },
  }
}
