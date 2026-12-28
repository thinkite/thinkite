# Web

[app.thinkite.dev](https://app.thinkite.dev), on Cloudflare: what people use in a browser. The website is in [`packages/website`](../website).

- `/device`: adds a computer to an account after `thinkite login`. It is made of the desktop app's components and theme, and talks to the
  [account service](../account).
- `/` leads to the website until Thinkite itself runs here.

```bash
bun run dev      # http://localhost:5173/device, with the account service on http://localhost:8787
bun run build    # into dist/
```

Cloudflare builds and publishes it when `main` changes here or in `packages/desktop/src`.
