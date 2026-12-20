// The one stylesheet, served at /style.css. Kept as a module so the build (tsc to dist/) carries it.
// Colours from assets/brand (teal accent); light and dark by prefers-color-scheme. Text and
// controls meet WCAG AA contrast on their backgrounds in both schemes. No web fonts: the system's.
// The ornament (src/web/patterns.ts: labyrinth, plait, mandala) is served as SVG and used as a CSS
// mask over the accent colour, faint, and only where it never sits under text.
export const CSS = `
:root {
  color-scheme: light;
  --bg: #F7F8FA; --card: #FFFFFF; --ink: #10201F; --muted: #56645F; --line: #DCE3E1;
  --soft: #E8F5F1; --accent: #0B7168; --accent-hover: #095C55; --on-accent: #FFFFFF;
  --link: #0B7168; --focus: #0B7168;
  --danger: #B42318; --danger-soft: #FDECEA;
  --warn: #8A4B00; --warn-soft: #FFF4E0;
  --ok: #0B6B3A; --ok-soft: #E4F5EA;
  --log-bg: #13201F; --log-ink: #D7E4E1;
  --shadow: 0 1px 2px #10201F14, 0 1px 3px #10201F0F;
  --radius: .6rem;
  --orn: .07;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #0E1716; --card: #152120; --ink: #E7EFED; --muted: #9AA9A6; --line: #2A3A38;
    --soft: #173330; --accent: #2DB8A8; --accent-hover: #5FD3C4; --on-accent: #06201D;
    --link: #5FD3C4; --focus: #5FD3C4;
    --danger: #F97066; --danger-soft: #3A1A17;
    --warn: #FDB022; --warn-soft: #33270F;
    --ok: #6CE9A6; --ok-soft: #12301F;
    --log-bg: #0A1110; --log-ink: #CFDCD9;
    --shadow: none;
    --orn: .11;
  }
}
* { box-sizing: border-box; }
html { background: var(--bg); }
body { margin: 0; font: 16px/1.5 var(--sans); color: var(--ink); -webkit-text-size-adjust: 100%; overflow-x: clip; }
body::before, header:not(.bare)::after, .card > h2::before, .empty::before, .stage::before {
  background: var(--accent); -webkit-mask: var(--m) center / contain no-repeat; mask: var(--m) center / contain no-repeat; }
/* A labyrinth quadrant in the page's lower right corner, behind everything; cards cover it. */
body::before { content: ""; position: fixed; z-index: -1; right: -15rem; bottom: -15rem; width: 36rem; height: 36rem;
  --m: url(/pattern-corner.svg); opacity: var(--orn); pointer-events: none; }

header { position: relative; display: flex; flex-wrap: wrap; gap: .75rem 1rem; align-items: center; padding: .6rem 1.25rem .95rem;
  background: var(--card); }
/* The header's lower edge: a plaited band. */
header:not(.bare)::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: .55rem;
  --m: url(/pattern-band.svg); -webkit-mask-repeat: repeat-x; mask-repeat: repeat-x; -webkit-mask-size: auto 100%; mask-size: auto 100%;
  -webkit-mask-position: left center; mask-position: left center; opacity: .55; pointer-events: none; }
header .brand { display: flex; align-items: center; }
header .brand img { display: block; height: 2.25rem; width: auto; }
header nav { display: flex; flex-wrap: wrap; gap: .25rem .9rem; align-items: center; margin-left: auto; }
header nav a { text-decoration: none; font-weight: 500; padding: .25rem .1rem; border-bottom: 2px solid transparent; }
header nav a:hover { border-bottom-color: var(--accent); }
header nav .who { color: var(--muted); }
header.bare { justify-content: center; background: transparent; border-bottom: 0; padding-top: 2.5rem; }
header.bare .brand img { height: 3rem; }

main { max-width: 60rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; }
h1 { font-size: 1.6rem; line-height: 1.25; margin: .25rem 0 1.25rem; letter-spacing: -.01em; }
h2 { font-size: 1.15rem; margin: 0 0 .75rem; }
.card > h2 { display: flex; align-items: center; gap: .5rem; }
.card > h2::before { content: ""; flex: none; width: 1.15em; height: 1.15em; --m: url(/pattern-knot.svg); opacity: .85; }
h3 { font-size: 1rem; margin: 1.25rem 0 .5rem; color: var(--muted); }
p { margin: .5rem 0; }
a { color: var(--link); text-underline-offset: .15em; }
a:hover { color: var(--accent-hover); }

.card { background: var(--card); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: var(--shadow);
  padding: 1.1rem 1.25rem; margin: 0 0 1.25rem; }
.card > :last-child { margin-bottom: 0; }
.card.message { border-left: 4px solid var(--warn); }

table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .6rem .6rem; border-bottom: 1px solid var(--line); vertical-align: middle; }
th { font-size: .8rem; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
tbody tr:last-child td { border-bottom: 0; }
tbody tr:hover td { background: var(--soft); }
td:last-child { text-align: right; white-space: nowrap; }
td:only-child, td:first-child:last-child { text-align: left; }

form { margin: .75rem 0; }
form.inline { display: inline-flex; flex-wrap: wrap; gap: .4rem; align-items: center; margin: 0; }
form.row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: flex-end; }
form.row label { margin: 0; flex: 1 1 14rem; }
fieldset { border: 1px solid var(--line); border-radius: var(--radius); margin: 1rem 0; }
label { display: block; margin: .5rem 0; font-weight: 500; }
label > input:not([type=checkbox]), label > select { display: block; width: 100%; margin-top: .25rem; font-weight: 400; }
label:has(> input[type=checkbox]) { display: inline-flex; gap: .4rem; align-items: center; font-weight: 400; }

input, select, button { font: inherit; color: inherit; }
input, select { padding: .45rem .65rem; border: 1px solid var(--line); border-radius: .45rem; background: var(--card); min-height: 2.4rem; }
input:hover, select:hover { border-color: var(--muted); }
input[type=file] { padding: .35rem; }
input[type=checkbox] { min-height: 0; width: 1.05rem; height: 1.05rem; accent-color: var(--accent); }
button { cursor: pointer; padding: .45rem .95rem; min-height: 2.4rem; border-radius: .45rem; font-weight: 600;
  border: 1px solid var(--accent); background: transparent; color: var(--link); }
button:hover { background: var(--soft); }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
button.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
button.danger { border-color: var(--danger); color: var(--danger); background: transparent; }
button.danger:hover { background: var(--danger-soft); }
button.ghost { border-color: var(--line); color: var(--ink); font-weight: 500; }
button.ghost:hover { border-color: var(--muted); background: var(--soft); }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
input:focus-visible, select:focus-visible { outline-offset: 0; border-color: var(--focus); }

details { margin: 1rem 0 0; }
summary { cursor: pointer; color: var(--muted); font-weight: 500; }
summary:hover { color: var(--ink); }

.muted, .who { color: var(--muted); }
.empty { display: flex; align-items: center; gap: .8rem; }
.empty::before { content: ""; flex: none; width: 2.6rem; height: 2.6rem; --m: url(/pattern-vignette.svg); opacity: .3; }
.badge { display: inline-block; padding: .1rem .55rem; border-radius: 999px; font-size: .82rem; font-weight: 600; line-height: 1.5;
  white-space: nowrap; border: 1px solid var(--line); color: var(--muted); background: transparent; }
.badge.free { color: var(--accent); border-color: transparent; background: var(--soft); }
.badge.live { color: var(--on-accent); border-color: transparent; background: var(--accent); }
.badge.ok { color: var(--ok); border-color: transparent; background: var(--ok-soft); }
.badge.warn { color: var(--warn); border-color: transparent; background: var(--warn-soft); }
.badge.bad { color: var(--danger); border-color: transparent; background: var(--danger-soft); }
.why { display: block; margin-top: .3rem; font-size: .88rem; color: var(--muted); white-space: normal; }

pre, pre.log { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 24rem; overflow-y: auto; margin: .5rem 0 0;
  font: .8rem/1.55 var(--mono); padding: .8rem 1rem; border-radius: .45rem; background: var(--log-bg); color: var(--log-ink); }
.eula { white-space: pre-wrap; max-height: 32rem; overflow-y: auto; padding: .8rem 1rem; border: 1px solid var(--line);
  border-radius: .45rem; background: var(--bg); }
.notice { padding: .7rem .9rem; border: 1px solid transparent; border-left: 4px solid var(--warn); border-radius: .45rem;
  background: var(--warn-soft); color: var(--ink); margin: 0 0 1.25rem; }
.notice.info { border-left-color: var(--accent); background: var(--soft); }
span.notice { display: block; margin: .4rem 0 0; font-size: .9rem; }

.auth { max-width: 24rem; margin: 1.5rem auto 0; }
/* Sign-in: a mandala in a plait ring and a labyrinth ring, centred behind the card, turning slowly. */
.stage { position: relative; isolation: isolate; }
.stage::before { content: ""; position: absolute; z-index: -1; left: 50%; top: 50%; width: min(46rem, 135vw); aspect-ratio: 1;
  transform: translate(-50%, -50%); --m: url(/pattern-seal.svg); opacity: calc(var(--orn) * 1.3); pointer-events: none;
  animation: orn-turn 600s linear infinite; }
@keyframes orn-turn { to { transform: translate(-50%, -50%) rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .stage::before { animation: none; } }
body:has(.stage)::before { display: none; }
.auth h1 { text-align: center; font-size: 1.35rem; }
.auth button.primary { width: 100%; margin-top: .5rem; }
.auth details form button { width: 100%; }

@media (max-width: 40rem) {
  header { padding: .5rem .9rem; }
  header .brand img { height: 1.9rem; }
  body::before { display: none; }
  main { padding: 1rem .75rem 2rem; }
  .card { padding: .9rem; }
  table, tbody, tr, td { display: block; width: 100%; }
  thead { display: none; }
  tr { padding: .55rem 0; border-bottom: 1px solid var(--line); }
  tbody tr:last-child { border-bottom: 0; }
  td { border: 0; padding: .15rem 0; text-align: left; }
  td:last-child { text-align: left; white-space: normal; padding-top: .4rem; }
  tbody tr:hover td { background: transparent; }
}
`;
