import 'preact'

/** Ionic web components in Preact JSX: any prop (set as property when defined), `onionXxx` events. */
declare module 'preact' {
  namespace JSX {
    interface IntrinsicElements {
      [tag: `ion-${string}`]: { [prop: string]: unknown; children?: preact.ComponentChildren }
    }
  }
}
