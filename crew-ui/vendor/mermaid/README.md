# Vendored Mermaid

- Component: [Mermaid](https://github.com/mermaid-js/mermaid) `mermaid@12.4.1` (MIT), released 2026-12-01.
- File: `mermaid.min.js`, copied unmodified from the npm package `dist/mermaid.min.js`. It is one classic script that defines `globalThis.mermaid`.
- npm integrity: `sha512-8uCLCSeow+N6CrNzAB54lbNFipC1DOPXZeOTeSlfvJaNUohg0A9eebmJNxs4Ik/OyEDqmF2thvyCzkwkmNnTtg==`
- File SHA-512 starts with `7a61453d878f8a395fe7` (see `plan-diagrams.test.mjs`, which pins the full digest).
- Licenses: `LICENSE` and `THIRD_PARTY_NOTICES` (Mermaid's own) and `THIRD-PARTY-LICENSES.txt` (the packages bundled inside it, from the versions listed in its source map). One of them, `elkjs`, is under EPL-2.0 or GPL-3.0-or-later and is redistributed unmodified; its source is at <https://github.com/kieler/elkjs>.

Reproduce / update:

```sh
dir=$(mktemp -d) && cd "$dir" && npm pack mermaid@<version> && tar xzf mermaid-*.tgz
cp package/dist/mermaid.min.js package/LICENSE package/THIRD_PARTY_NOTICES <repo>/crew-ui/vendor/mermaid/
```

Then rebuild `THIRD-PARTY-LICENSES.txt` from `package/dist/mermaid.min.js.map`, and update the version, integrity and digest above and in `plan-diagrams.test.mjs`.

The server serves the file at `vendor/mermaid.min.js`, behind the same host and identity checks as the page. The page reads it only when a plan has a diagram and adds it as an inline script (the CSP allows only inline script; no network, no CDN). The diagrams are shown as `data:` images, which is why the policy has `img-src data:`.
