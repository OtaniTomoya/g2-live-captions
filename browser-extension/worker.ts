chrome.action.onClicked.addListener((tab) => {
  const failed = () => {
    void chrome.action.setBadgeText({ text: '!' })
    void chrome.action.setTitle({ title: 'サイドパネルを開けません。最新版のChromeかEdgeで再度お試しください。' })
  }
  if (!chrome.sidePanel?.open || tab.id === undefined || tab.incognito) return failed()
  void chrome.sidePanel.open({ tabId: tab.id }).then(() => {
    void chrome.action.setBadgeText({ text: '' })
    void chrome.action.setTitle({ title: 'このタブでブラウザー連携を開く' })
  }, failed)
})
