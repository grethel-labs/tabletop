# Branding

The files in [`assets/brand/`](../assets/brand/) are the marks of this service. They belong
to one family with the other Grethel Labs services (identity, inference) and with
[OpsTend](https://github.com/grethel-labs/opstend). They are a variant in that family's
style, not an approved Grethel Labs mark. Every mark of the family follows the same rules:

- **Tile.** A 64-unit square with corner radius 13 and a 2-unit edge, as in OpsTend's mark.
- **Space.** The drawing keeps at least 10 units from the edge of the tile.
- **Drawing.** Dark solid bodies and one teal gesture: a 5-unit stroke with round caps.
  At most two mint accents. No detail is smaller than 4 units, so the mark still reads
  at 16 px.
- **Light and dark.** `prefers-color-scheme` classes inside the SVG switch the colours;
  `logo-light.svg` and `logo-dark.svg` carry one scheme each.
- **Colours** from the [Grethel Labs brand kit](https://github.com/grethel-labs/.github/tree/main/brand-kit):
  ink `#111827`, off-white `#F7F8FA`, teal `#0B7168` on light and `#2DB8A8` on dark
  backgrounds, mint `#A4F2E3`.
- **Wordmark.** The tile, then the name in lowercase in Inter ExtraBold (800) with
  letter-spacing −1, and under it "BY GRETHEL LABS" in Inter SemiBold (600) with
  letter-spacing 2, in teal (`#0B7168` light, `#5FD3C4` dark).
- **Banner.** 1600 × 440, as identity's and inference's, not the brand kit's 2400 × 800, so
  the services' READMEs look alike. A plain background (`#F6F8F7` light, `#0D1117` dark),
  the tile, the name, one line in muted grey and the byline in teal. No frame, grid,
  gradient or shadow.
- **Type.** Inter (SIL Open Font License 1.1), shaped with HarfBuzz (with its kerning) and
  converted to paths; no font is loaded. The sizes match identity's wordmark.

The idea of this mark: a d20 mid-roll, landing on a natural 20. The die is tilted 18°,
drawn on a vertex with its three neighbouring faces split by knockouts; its front face
shows "20" knocked out in Inter ExtraBold. The teal gesture is the motion arc behind the
die, and the two mint accents are sparks.

Two deliberate deviations from the family's rules, chosen for this mark:

- **A second teal element.** The front face is teal too, so the 20 is the brightest
  thing in the tile. The arc stays the one teal stroke.
- **The "20" is finer than 4 units.** It reads from 32 px; at 16 px the face reads as a
  teal triangle on a dark die, and the arc and the tilt carry the mark.

| File | Use |
| --- | --- |
| `icon.svg` | the tile alone; follows the light or dark colour scheme of the viewer; meant as the portal's own icon |
| `logo.svg` | tile and wordmark; follows the colour scheme |
| `logo-light.svg`, `logo-dark.svg` | for light and dark backgrounds; the README shows them in a `<picture>` |
| `banner.svg` | 1600 × 440: tile, name, one line and byline; follows the colour scheme |
| `icon-512.png` | the light tile as a 512 × 512 PNG, for places that do not take SVG |

The SVG files are vectors with a `<title>` (the icon an `aria-label`), without raster
images, scripts or external resources.

The marks use nothing of Foundry VTT's name or marks.

Apache-2.0 does not grant trademark rights. Ask Grethel Labs before using the marks
outside this project.
