import { frameHost } from './frames'
import { access, onOwnerDisconnect, sweep } from './permission'
import { service } from './site'

chrome.action.onClicked.addListener(async (tab) => {
  let hash = ''
  try {
    const tabId = tab.id
    if (tabId === undefined || !tab.url || !service(tab.url)) throw Error()
    const [doc] = await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] })
    if (!doc?.documentId) throw Error()
    const [claim] = await chrome.scripting.executeScript({
      target: { tabId, documentIds: [doc.documentId] },
      func: () => window.presenterClaim?.(),
    })
    if (claim?.result) hash = [tabId, doc.documentId, claim.result].join('/')
  } catch {}
  await chrome.windows.create({
    url: chrome.runtime.getURL('index.html') + '#' + hash,
    type: 'popup',
    width: 480,
    height: 780,
  })
})

const host = frameHost()
if (host) {
  const { remove } = access(host)
  const cleanup = () => {
    void sweep(remove).catch(() => {})
  }
  const disconnected = () => {
    void onOwnerDisconnect(remove).catch(() => {})
  }
  chrome.runtime.onStartup.addListener(cleanup)
  chrome.runtime.onInstalled.addListener(cleanup)
  chrome.permissions.onAdded.addListener(cleanup)
  chrome.windows.onRemoved.addListener(disconnected)
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name === 'frame-owner' && port.sender?.id === chrome.runtime.id)
      port.onDisconnect.addListener(disconnected)
  })
}
