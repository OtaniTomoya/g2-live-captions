export const id = 'file_1'
export const metadataFor = (marker: string) => ({
  id,
  version: '1',
  ownedByMe: true,
  shared: false,
  permissions: [{ type: 'user', role: 'owner' }],
  trashed: false,
  capabilities: { canEdit: true },
  mimeType: 'application/vnd.google-apps.document',
  appProperties: { g2Document: marker },
})
export const doc = {
  documentId: id,
  revisionId: 'a',
  tabs: [
    {
      tabProperties: { tabId: 't.synthetic' },
      documentTab: {
        body: {
          content: [
            { sectionBreak: {}, endIndex: 1 },
            { startIndex: 1, endIndex: 2, paragraph: { elements: [{ textRun: { content: '\n' } }] } },
          ],
        },
      },
    },
  ],
}
export const result = { documentId: id, writeControl: { requiredRevisionId: 'b' } }
