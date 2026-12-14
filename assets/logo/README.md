# JailCoin logo

Gold coin with three bars and a breaking chain. No text, so it stays readable at 32 px.

| File | Use |
|---|---|
| `jailcoin-512.png` | token logo on a DEX, a wallet or a listing site (square, dark background) |
| `jailcoin-512-circle.png` | same mark, circular with transparent corners, for round avatars |
| `jailcoin-256.png` | medium lists and portfolio views |
| `jailcoin-128.png` | app icons |
| `jailcoin-32.png` | favicon |

`jailcoin-j-*` is the alternate mark: a serif `J` behind bars. Same sizes, same rules.

## Rules that keep a token logo usable

- PNG, square, 512 by 512. Most listing forms reject a JPEG, a copy with text, or a picture
  smaller than 200 px.
- Keep the mark centred with a margin of about 8 % of the canvas, so a round crop does not cut it.
- Do not add the ticker to the image. The listing form already shows the ticker beside the logo.
- One file, one mark. Do not change the logo after the first listing: wallets cache it.

## Where the logo is needed

1. The DEX or aggregator listing form (for example a token list pull request): name, symbol,
   decimals, address per chain, and this 512 px PNG.
2. Block explorers: most read the logo from the token list, so nothing extra is needed.
3. Your own site: `ui/public/` and the header mark, if you want the coin there too.

The source images are `candidate-c.png` (primary) and `candidate-a.png` (alternate) at 1024 px.
