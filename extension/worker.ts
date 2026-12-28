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
