# Minimal custom emoji assets

The `emojis/*.png` files are transparent 128×128 custom Discord emoji images.
They use Lucide line icon geometry with a pale gray stroke, a narrow graphite
edge and generous transparent padding. They are uploaded to the bot's own
application, not referenced from another Discord server. No Unicode emoji or
third-party Discord emoji IDs are used as replacements.

Sources: [Lucide icons](https://lucide.dev/icons/) and
[Lucide repository](https://github.com/lucide-icons/lucide), pinned to
[commit c7977adf07596b573bb01ff83e9c29501d1e341b](https://github.com/lucide-icons/lucide/tree/c7977adf07596b573bb01ff83e9c29501d1e341b).
The upstream license is preserved in [LUCIDE-LICENSE.txt](./LUCIDE-LICENSE.txt):
ISC for Lucide and the included MIT notice for Feather-derived geometry.

| File key | Lucide source icon |
| --- | --- |
| order | shopping-bag |
| support | message-circle |
| payment | wallet |
| paid | check |
| close | lock-keyhole |
| star | star |
| bank | landmark |
| promptpay | qr-code |
| wallet | smartphone |
| paypal | credit-card |
| link | external-link |
| archive | archive |
| warning | circle-exclamation-point |

The `paypal` and `wallet` icons represent payment categories; they are neutral
icons, not PayPal or TrueMoney brand logos. `assets/emojis/generate.mjs` rebuilds
the PNG files from the retained SVG sources using the development dependency
`@resvg/resvg-js`. Runtime setup uses the bundled PNGs and needs no renderer.

Application emoji API: [Discord Emoji Resource](https://docs.discord.com/developers/resources/emoji#emoji-object-application-owned-emoji).
Discord permits application-owned emojis without `USE_EXTERNAL_EMOJIS`.

