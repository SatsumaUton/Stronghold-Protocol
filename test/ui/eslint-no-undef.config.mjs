// 只为「客户端有没有用到未定义的符号」这一件事准备的 ESLint 配置。
// 放在 test/ui/ 下随仓库发布，供 client-undefined-symbols.test.js 调用。
export default [
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        // browser
        window: 'readonly', document: 'readonly', navigator: 'readonly', location: 'readonly', history: 'readonly',
        localStorage: 'readonly', sessionStorage: 'readonly', screen: 'readonly', visualViewport: 'readonly',
        screenOrientation: 'readonly', devicePixelRatio: 'readonly', getComputedStyle: 'readonly', matchMedia: 'readonly',
        alert: 'readonly', confirm: 'readonly', prompt: 'readonly', scrollTo: 'readonly', getSelection: 'readonly',
        addEventListener: 'readonly', removeEventListener: 'readonly', dispatchEvent: 'readonly',
        requestAnimationFrame: 'readonly', cancelAnimationFrame: 'readonly', requestIdleCallback: 'readonly',
        cancelIdleCallback: 'readonly', queueMicrotask: 'readonly', reportError: 'readonly', structuredClone: 'readonly',
        fetch: 'readonly', caches: 'readonly', indexedDB: 'readonly', crypto: 'readonly', performance: 'readonly',
        atob: 'readonly', btoa: 'readonly', console: 'readonly', reportError2: 'readonly',
        setTimeout: 'readonly', clearTimeout: 'readonly', setInterval: 'readonly', clearInterval: 'readonly',
        // constructors / classes
        Element: 'readonly', HTMLElement: 'readonly', SVGElement: 'readonly', Node: 'readonly', NodeList: 'readonly',
        HTMLScriptElement: 'readonly', Event: 'readonly', EventTarget: 'readonly', CustomEvent: 'readonly',
        ErrorEvent: 'readonly', CloseEvent: 'readonly', MessageEvent: 'readonly', ProgressEvent: 'readonly',
        DragEvent: 'readonly', KeyboardEvent: 'readonly', MouseEvent: 'readonly', PointerEvent: 'readonly',
        TouchEvent: 'readonly', WheelEvent: 'readonly', FocusEvent: 'readonly', InputEvent: 'readonly',
        DOMException: 'readonly', MutationObserver: 'readonly', ResizeObserver: 'readonly', IntersectionObserver: 'readonly',
        AbortController: 'readonly', AbortSignal: 'readonly', Headers: 'readonly', Request: 'readonly', Response: 'readonly',
        FormData: 'readonly', Blob: 'readonly', File: 'readonly', FileReader: 'readonly', URL: 'readonly',
        URLSearchParams: 'readonly', TextEncoder: 'readonly', TextDecoder: 'readonly', Image: 'readonly', Audio: 'readonly',
        ImageData: 'readonly', Path2D: 'readonly', CanvasRenderingContext2D: 'readonly', WebGL2RenderingContext: 'readonly',
        WebGLRenderingContext: 'readonly', CSSAnimation: 'readonly', CSSKeyframesRule: 'readonly', Animation: 'readonly', OffscreenCanvas: 'readonly', createImageBitmap: 'readonly',
        AudioContext: 'readonly', AudioBuffer: 'readonly', AudioWorkletNode: 'readonly', OfflineAudioContext: 'readonly',
        VideoFrame: 'readonly', FontFace: 'readonly', CSS: 'readonly', DOMParser: 'readonly', XMLSerializer: 'readonly',
        Notification: 'readonly', WebSocket: 'readonly', Worker: 'readonly', BroadcastChannel: 'readonly',
        MessageChannel: 'readonly', MessagePort: 'readonly', IDBKeyRange: 'readonly', EventSource: 'readonly',
        innerWidth: 'readonly', innerHeight: 'readonly', top: 'readonly', parent: 'readonly', self: 'readonly',
        globalThis: 'readonly', TrustedTypePolicy: 'readonly', TrustedTypePolicyFactory: 'readonly',
      },
    },
    rules: { 'no-undef': 'error' },
  },
];
