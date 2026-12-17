declare module 'virtual:jp-fonts' {
  const fonts: [string, () => Promise<string>][]
  export default fonts
}
declare module 'pdfmake/build/pdfmake.min.js' {
  import * as pdf from 'pdfmake/build/pdfmake'
  export default pdf
}
declare module 'virtual:lens-romanization' {
  const map: Record<string, string>
  export default map
}
