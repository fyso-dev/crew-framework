# Vendored Deep Chat

- Component: [Deep Chat](https://github.com/OvidijusParsiunas/deep-chat) `deep-chat@2.5.1` (MIT), a framework-free `<deep-chat>` web component.
- File: `deepChat.bundle.js`, copied unmodified from the npm package `dist/deepChat.bundle.js` (self-contained: remarkable, speech-to-element and fetch-event-source are inside it).
- npm integrity: `sha512-ZLyaSx6z5tScVtIEtqLDQ+zfWqbexntiz0hAdY0N+G68QkH7we5K/WFlo1xczxlF/L8VvCw0O2aKL6fVcpHmZA=`
- File SHA-512 starts with `5cbf49c32152574a7d35` (see the test, which pins the full digest).
- Licenses: `LICENSE` (Deep Chat) and `THIRD-PARTY-LICENSES.txt` (bundled dependencies).

Reproduce / update:

```sh
dir=$(mktemp -d) && cd "$dir" && npm pack deep-chat@<version> && tar xzf deep-chat-*.tgz
cp package/dist/deepChat.bundle.js package/LICENSE <repo>/crew-ui/vendor/deep-chat/
```

Then update the version, integrity and digest above and in `operator-chat.test.mjs`.

The server inlines the file into the page inside an IIFE (the CSP allows only inline script; no network, no CDN). The
bundle's `new Function` is only reached when a component attribute is given as a string; the page configures it with
JavaScript properties only, so the CSP never needs `unsafe-eval`.
